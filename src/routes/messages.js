const prisma = require('../db');
const { notify } = require('../services/push');
const { getLimits } = require('../services/plan-limits');
const { usersWithFreeSlot } = require('../services/slot-availability');
const P = require('../services/presence');
const { notifyNewMessage } = require('../services/message-push');
const R = require('../services/message-extras');

async function messageRoutes(app) {
  app.get('/connection/:connectionId', { preHandler: [app.authenticate] }, async (request, reply) => {
    var connectionId = request.params.connectionId;
    // connection membership: this route previously returned the whole
    // conversation to anyone holding the id.
    var conn = await prisma.connection.findUnique({ where: { id: connectionId }, select: { userAId: true, userBId: true, userAPhoto: true, userBPhoto: true, isActive: true } });
    if (!conn) return reply.code(404).send({ error: 'Connection not found.' });
    var isA = conn.userAId === request.user.id;
    if (!isA && conn.userBId !== request.user.id) return reply.code(403).send({ error: 'You are not part of this connection.' });

    // Seen times: the first time the other person loads a message, record when (unless they hide their status).
    try {
      var reader = await prisma.user.findUnique({ where: { id: request.user.id }, select: { showActivity: true } });
      if (!reader || reader.showActivity !== false) await prisma.message.updateMany({ where: { connectionId: connectionId, senderId: { not: request.user.id }, readAt: null }, data: { readAt: new Date(), isRead: true } });
    } catch (e) { /* never block loading the chat */ }
    var msgs = await prisma.message.findMany({ where: { connectionId: connectionId }, include: { sender: { select: { alias: true } } }, orderBy: { createdAt: 'desc' }, take: 100 });
    msgs.reverse();

    // Photos are earned like faces: you see them once you have revealed.
    var revealed = isA ? !!conn.userAPhoto : !!conn.userBPhoto;
    if (!revealed) {
      msgs = msgs.map(function (m) {
        if (m.type !== 'photo' || m.senderId === request.user.id) return m;
        return Object.assign({}, m, { type: 'photo_locked', content: '' });
      });
    }
    // Online / typing / seen (null when either person has turned it off).
    var presence = null;
    try { presence = await P.forConnection(conn, connectionId, request.user.id, !!(request.query && request.query.typing)); } catch (e) { presence = null; }
    if (!presence) msgs = msgs.map(function (m) { return Object.assign({}, m, { readAt: null }); });
    msgs = await R.decorate(msgs, request.user.id);
    return { messages: msgs, revealed: revealed, presence: presence };
  });
  app.get('/circle/:circleId', { preHandler: [app.authenticate] }, async (request, reply) => {
    var circleId = request.params.circleId;
    // This route previously returned every message to anyone holding the id.
    var me = await prisma.circleMember.findFirst({ where: { circleId: circleId, userId: request.user.id, isActive: true } });
    if (!me) return reply.code(403).send({ error: 'You are not a member of this circle.' });

    // Opening the circle chat marks it read for this member (home screen unread counts).
    if (me) prisma.circleMember.update({ where: { id: me.id }, data: { lastReadAt: new Date() } }).catch(function () {});
    var msgs = await prisma.message.findMany({ where: { circleId: circleId }, include: { sender: { select: { alias: true } } }, orderBy: { createdAt: 'desc' }, take: 100 });
    msgs.reverse();

    // Photos are earned like faces: you see them once you have revealed. The
    // redaction has to happen here - hiding them client-side would still send
    // the image over the wire.
    var revealed = !!me.selfiePhoto;
    if (!revealed) {
      msgs = msgs.map(function (m) {
        if (m.type !== 'photo' || m.senderId === request.user.id) return m;
        return Object.assign({}, m, { type: 'photo_locked', content: '' });
      });
    }
    var presence = null;
    try { presence = await P.forCircle(circleId, request.user.id, !!(request.query && request.query.typing)); } catch (e) { presence = null; }
    msgs = await R.decorate(msgs, request.user.id);
    return { messages: msgs, revealed: revealed, presence: presence };
  });

  // Privacy: show online status, last active, typing and read receipts (on by default).
  app.get('/activity-setting', { preHandler: [app.authenticate] }, async (request) => {
    var u = await prisma.user.findUnique({ where: { id: request.user.id }, select: { showActivity: true } });
    return { show: !u || u.showActivity !== false };
  });
  app.post('/activity-setting', { preHandler: [app.authenticate] }, async (request) => {
    var show = (request.body || {}).show !== false;
    await prisma.user.update({ where: { id: request.user.id }, data: { showActivity: show } });
    if (!show) P.clearUser(request.user.id);
    return { show: show };
  });
  // Emoji reaction: { emoji }. Same emoji again removes it; another one replaces it.
  app.post('/:id/react', { preHandler: [app.authenticate] }, async (request, reply) => {
    const r = await R.react(request.params.id, request.user.id, (request.body || {}).emoji);
    if (r.error) return reply.code(r.status || 400).send({ error: r.error });
    return r;
  });
  app.post('/', { preHandler: [app.authenticate] }, async (request) => {
    const { connectionId, circleId, content, type } = request.body;
    // Only people in the chat can post to it (any signed-in user with the id could before).
    if (circleId) {
      const member = await prisma.circleMember.findFirst({ where: { circleId: circleId, userId: request.user.id, isActive: true }, select: { id: true } });
      if (!member) return { error: 'You are not a member of this circle.' };
    } else if (connectionId) {
      const own = await prisma.connection.findUnique({ where: { id: connectionId }, select: { userAId: true, userBId: true } });
      if (!own || (own.userAId !== request.user.id && own.userBId !== request.user.id)) return { error: 'You are not part of this connection.' };
    } else return { error: 'connectionId or circleId is required.' };
    // ── Free-tier Deep Connection trial: free for 1 week from registration, then read-only ──
    if (connectionId && !circleId) {
      const sender = await prisma.user.findUnique({ where: { id: request.user.id }, select: { plan: true, planExpiresAt: true, createdAt: true } });
      let plan = sender.plan || 'free';
      if (sender.planExpiresAt && sender.planExpiresAt < new Date()) plan = 'free';
      if (plan === 'free') {
        const weekMs = 7 * 24 * 60 * 60 * 1000;
        const elapsed = Date.now() - new Date(sender.createdAt).getTime();
        if (elapsed > weekMs) {
          return { locked: true, upgrade: true, code: 'TRIAL_ENDED',
                   message: 'Your free week of deep connections has ended. Subscribe to Riff Single, Explorer, or Inner Circle to keep sending messages.' };
        }
      }
    }
    // ── Blocking: refuse messages between blocked users, in either direction ──
    if (connectionId) {
      const conn = await prisma.connection.findUnique({ where: { id: connectionId }, select: { userAId: true, userBId: true } });
      if (conn) {
        const otherId = conn.userAId === request.user.id ? conn.userBId : conn.userAId;
        const blockedPair = await prisma.block.findFirst({
          where: { OR: [ { blockerId: request.user.id, blockedId: otherId }, { blockerId: otherId, blockedId: request.user.id } ] },
        });
        // Silent: the sender is not told they are blocked. The connection has
        // already ended, and telling an abuser they are blocked can escalate.
        if (blockedPair) return { message: null, delivered: false };
      }
    }
    var priorCount = 0;
    if (connectionId && !circleId) {
      priorCount = await prisma.message.count({ where: { connectionId: connectionId } });
    }

    const replyToId = await R.validReply((request.body || {}).replyToId, connectionId, circleId);
    const message = await prisma.message.create({ data: { connectionId, circleId, senderId: request.user.id, content, type: type || 'text', replyToId: replyToId }, include: { sender: { select: { alias: true } } } });

    if (connectionId && !circleId && priorCount === 0) {
      // Fire and forget: a failed push must never fail the message send.
      (async function () {
        try {
          var conn = await prisma.connection.findUnique({ where: { id: connectionId }, select: { userAId: true, userBId: true } });
          if (!conn) return;
          var recipient = conn.userAId === request.user.id ? conn.userBId : conn.userAId;
          var sender = await prisma.user.findUnique({ where: { id: request.user.id }, select: { alias: true } });
          var who = sender ? sender.alias : 'Someone';
          await notify(recipient, 'first_message', who + ' said hello', 'Your new connection has sent you a message.', { connectionId: connectionId, screen: 'deep' });
        } catch (e) { /* already logged in notify */ }
      })();
    }
    // Notify the others (fire and forget: never slows or fails the send).
    notifyNewMessage(message, request.user.id, { firstMessage: !!(connectionId && !circleId && priorCount === 0) });
    return { message };
  });

  // Get or create a connection — with plan-based limits
  app.post('/connect', { preHandler: [app.authenticate] }, async (request) => {
    var matchId = request.body.matchId;
    var score = parseFloat(request.body.score) || 50;
    if (!matchId) return { error: 'matchId required' };
    var myId = request.user.id;
    var ids = [myId, matchId].sort();

    // Check if connection already exists (always allow existing ones)
    var existing = await prisma.connection.findFirst({
      where: { OR: [{ userAId: ids[0], userBId: ids[1] }, { userAId: ids[1], userBId: ids[0] }] },
    });
    if (existing) return { connection: existing };

    // create:false lets the chat screen look without committing a slot - the
    // row is now created when the first message is sent, not when it is opened.
    if (request.body.create === false) return { connection: null };

    // Check plan limits before creating new connection
    var user = await prisma.user.findUnique({ where: { id: myId }, select: { plan: true, planExpiresAt: true, createdAt: true } });
    var plan = user.plan || 'free';
    if (user.planExpiresAt && user.planExpiresAt < new Date()) plan = 'free';
    var limits = getLimits(plan);

    // Same 7-day free trial as sending messages: once it has ended, no new connections either.
    if (plan === 'free' && Date.now() - new Date(user.createdAt).getTime() > 7 * 24 * 60 * 60 * 1000) {
      return { error: 'Your 7-day free trial has ended. Choose a plan to start new Deep Connections.', code: 'TRIAL_ENDED', locked: true, upgrade: true };
    }

    if (limits.deepConnections === 0) {
      return { error: 'Your plan does not include deep connections. Upgrade to Explorer or Inner Circle.', code: 'PLAN_LIMIT' };
    }

    if (limits.deepConnections !== -1) {
      {
        // Every plan, free included: the limit is per ACTIVE connection (at a time).
        var activeCount = await prisma.connection.count({
          where: { OR: [{ userAId: myId }, { userBId: myId }], isActive: true },
        });
        if (activeCount >= limits.deepConnections) {
          return {
            error: plan === 'inner_circle' ? 'You have reached your limit of 5 active connections. End one to start a new connection.'
              : plan === 'free' ? 'The free plan includes one active Deep Connection at a time. Fade your current connection, or upgrade to connect with more people at once.'
              : 'You have reached your deep connection limit (' + limits.deepConnections + ' on ' + plan + ' plan). Upgrade to get more connections.',
            code: 'PLAN_LIMIT',
            current: activeCount,
            limit: limits.deepConnections,
            plan: plan,
          };
        }
      }
    }

    // The other person must have room too, or they could never reply.
    var targetFree = await usersWithFreeSlot([matchId]);
    if (!targetFree.has(matchId)) {
      return { error: "This person isn't taking new connections right now. Try another match.", code: 'MATCH_UNAVAILABLE' };
    }

    // Create new connection
    var conn = await prisma.connection.create({ data: { userAId: ids[0], userBId: ids[1], compatScore: score, stage: 'open' } });
    return { connection: conn };
  });
}
module.exports = messageRoutes;
