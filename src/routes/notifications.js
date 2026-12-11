const prisma = require('../db');
const { Expo } = require('expo-server-sdk');
const { DEFAULT_PREFS } = require('../services/push');
async function notificationRoutes(app) {
  app.post('/register-token', { preHandler: [app.authenticate] }, async (request) => {
    // Was a stub returning success without storing anything.
    var token = (request.body || {}).token;
    if (typeof token !== 'string' || !token.trim()) return { error: 'A push token is required.' };
    if (!Expo.isExpoPushToken(token)) return { error: 'That is not a valid Expo push token.' };
    await prisma.user.update({ where: { id: request.user.id }, data: { pushToken: token } });
    return { status: 'registered' };
  });

  app.get('/prefs', { preHandler: [app.authenticate] }, async (request) => {
    var u = await prisma.user.findUnique({ where: { id: request.user.id }, select: { notificationPrefs: true, pushToken: true } });
    return { prefs: Object.assign({}, DEFAULT_PREFS, (u && u.notificationPrefs) || {}), hasToken: !!(u && u.pushToken) };
  });

  app.post('/prefs', { preHandler: [app.authenticate] }, async (request) => {
    var body = (request.body || {}).prefs;
    if (!body || typeof body !== 'object') return { error: 'No preferences supplied.' };
    var clean = {};
    Object.keys(DEFAULT_PREFS).forEach(function (k) {
      if (body[k] !== undefined) clean[k] = body[k] === true;
    });
    var u = await prisma.user.update({ where: { id: request.user.id }, data: { notificationPrefs: clean } });
    return { status: 'saved', prefs: Object.assign({}, DEFAULT_PREFS, u.notificationPrefs || {}) };
  });
  // Home screen "New for you": unread messages per deep connection and circle,
  // plus new circle members. Unread = messages from others after the later of
  // (when I last opened that chat, my own latest message there).
  app.get('/summary', { preHandler: [app.authenticate] }, async (request) => {
    var me = request.user.id;
    var later = function (a, b) { return !a ? (b || null) : !b ? a : (a > b ? a : b); };
    var conns = await prisma.connection.findMany({
      where: { OR: [{ userAId: me }, { userBId: me }], isActive: true, isPractice: false },
      select: { id: true, userAId: true, userBId: true, compatScore: true, userA: { select: { alias: true } }, userB: { select: { alias: true } } },
    });
    var mems = await prisma.circleMember.findMany({
      where: { userId: me, isActive: true, circle: { isActive: true } },
      select: { circleId: true, joinedAt: true, lastReadAt: true, circle: { select: { name: true } } },
    });
    var connIds = conns.map(function (c) { return c.id; });
    var circleIds = mems.map(function (m) { return m.circleId; });
    var reads = connIds.length ? await prisma.connectionRead.findMany({ where: { userId: me, connectionId: { in: connIds } } }) : [];
    var myConnLast = connIds.length ? await prisma.message.groupBy({ by: ['connectionId'], where: { connectionId: { in: connIds }, senderId: me }, _max: { createdAt: true } }) : [];
    var myCircleLast = circleIds.length ? await prisma.message.groupBy({ by: ['circleId'], where: { circleId: { in: circleIds }, senderId: me }, _max: { createdAt: true } }) : [];
    var pick = function (arr, key, id) { var r = arr.find(function (x) { return x[key] === id; }); return r ? (r._max ? r._max.createdAt : r.readAt) : null; };

    var deep = [];
    for (var i = 0; i < conns.length; i++) {
      var c = conns[i];
      var isA = c.userAId === me;
      var lastRead = pick(reads, 'connectionId', c.id);
      var mine = pick(myConnLast, 'connectionId', c.id);
      var cutoff = later(lastRead, mine);
      var w = { connectionId: c.id, senderId: { not: me } };
      if (cutoff) w.createdAt = { gt: cutoff };
      var unread = await prisma.message.count({ where: w });
      if (unread > 0) deep.push({ connectionId: c.id, otherUserId: isA ? c.userBId : c.userAId, alias: (isA ? c.userB : c.userA).alias || null, score: c.compatScore, unread: unread, isNew: !lastRead && !mine });
    }
    var circles = [];
    for (var j = 0; j < mems.length; j++) {
      var m = mems[j];
      var cut = later(m.lastReadAt, pick(myCircleLast, 'circleId', m.circleId));
      var wc = { circleId: m.circleId, senderId: { not: me } };
      if (cut) wc.createdAt = { gt: cut };
      var unreadC = await prisma.message.count({ where: wc });
      var newMembers = await prisma.circleMember.count({ where: { circleId: m.circleId, userId: { not: me }, joinedAt: { gt: cut || m.joinedAt } } });
      if (unreadC > 0 || newMembers > 0) circles.push({ circleId: m.circleId, name: m.circle ? m.circle.name : null, unread: unreadC, newMembers: newMembers });
    }
    var total = deep.reduce(function (t, d) { return t + d.unread; }, 0) + circles.reduce(function (t, x) { return t + x.unread; }, 0);
    return { deep: deep, circles: circles, totalUnread: total };
  });

  app.get('/', { preHandler: [app.authenticate] }, async (request) => {
    return { notifications: await prisma.notification.findMany({ where: { userId: request.user.id }, orderBy: { createdAt: 'desc' }, take: 50 }) };
  });
  app.post('/read', { preHandler: [app.authenticate] }, async (request) => {
    const { notificationId } = request.body;
    if (notificationId) await prisma.notification.update({ where: { id: notificationId }, data: { isRead: true } });
    else await prisma.notification.updateMany({ where: { userId: request.user.id, isRead: false }, data: { isRead: true } });
    return { status: 'read' };
  });
}
module.exports = notificationRoutes;
