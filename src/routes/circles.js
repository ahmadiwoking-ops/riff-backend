const prisma = require('../db');
const STAGE_ORDER = ['forming', 'chatting', 'questions', 'voice', 'reveal', 'connected'];
function isBefore(current, target) {
  var a = STAGE_ORDER.indexOf(current), b = STAGE_ORDER.indexOf(target);
  return a !== -1 && b !== -1 && a < b;
}
const { notifyMany } = require('../services/push');
const { getLimits } = require('../services/plan-limits');
const { getCircleStatus } = require('../services/circle-stages');
const { calculateMatchScore } = require('./questions');

async function circleRoutes(app) {
  // Get my circles
  app.get('/', { preHandler: [app.authenticate] }, async (request) => {
    const memberships = await prisma.circleMember.findMany({ where: { userId: request.user.id, isActive: true }, include: { circle: { include: { members: { where: { isActive: true }, include: { user: { select: { alias: true, trustScore: true, avatarEmoji: true, avatarColour: true, displayPhoto: true } } } } } } } });
    return { circles: memberships.map(m => m.circle) };
  });

  // Get circle detail
  app.get('/:id', { preHandler: [app.authenticate] }, async (request, reply) => {
    // People who left (or were replaced) can no longer open the circle.
    var mine = await prisma.circleMember.findFirst({ where: { circleId: request.params.id, userId: request.user.id }, select: { isActive: true } });
    if (mine && !mine.isActive) return reply.code(403).send({ error: 'You are no longer in this circle.', code: 'LEFT_CIRCLE' });
    return { circle: await prisma.circle.findUnique({ where: { id: request.params.id }, include: { members: { where: { isActive: true }, include: { user: { select: { id: true, alias: true, trustScore: true, avatarEmoji: true, avatarColour: true, displayPhoto: true, area: true, shareLocation: true } } } }, rounds: { orderBy: { roundNum: 'desc' }, take: 5, include: { answers: true } }, games: { where: { status: 'active' } } } }) };
  });

  // Join a circle — with plan-based limits
  app.post('/join', { preHandler: [app.authenticate] }, async (request) => {
    var circleId = request.body.circleId;
    if (!circleId) return { error: 'circleId required' };
    var myId = request.user.id;

    // Check if already a member
    var existing = await prisma.circleMember.findFirst({ where: { circleId: circleId, userId: myId } });
    if (existing && !existing.isActive) return { error: 'You left this circle, so you can\u2019t rejoin it.', code: 'LEFT_CIRCLE' };
    if (existing) return { status: 'already_member', member: existing };

    // Check plan limits
    var user = await prisma.user.findUnique({ where: { id: myId }, select: { plan: true, planExpiresAt: true } });
    var plan = user.plan || 'free';
    if (user.planExpiresAt && user.planExpiresAt < new Date()) plan = 'free';
    var limits = getLimits(plan);

    if (limits.circles === 0) {
      return { error: 'Your plan does not include friend circles. Upgrade to Explorer or Inner Circle.', code: 'PLAN_LIMIT' };
    }

    if (limits.circles !== -1) {
      if (plan === 'free') {
        // FREE = one friend circle EVER (lifetime). Count every membership regardless of status.
        var everCircles = await prisma.circleMember.count({ where: { userId: myId } });
        if (everCircles >= 1) {
          return {
            error: 'Free accounts include one friend circle. Subscribe to a paid plan to join more circles.',
            code: 'FREE_LIFETIME_LIMIT',
            current: everCircles,
            limit: 1,
            plan: plan,
          };
        }
      } else {
        var activeCircles = await prisma.circleMember.count({ where: { userId: myId, isActive: true } });
        if (activeCircles >= limits.circles) {
          return {
            error: plan === 'inner_circle' ? 'You have reached your limit of 5 active circles. Leave one to join a new circle.' : 'You have reached your friend circle limit (' + limits.circles + ' on ' + plan + ' plan). Upgrade to join more circles.',
            code: 'PLAN_LIMIT',
            current: activeCircles,
            limit: limits.circles,
            plan: plan,
          };
        }
      }
    }

    // Never place someone in a circle containing anyone they have blocked, or
    // anyone who has blocked them. Existing circles are left alone — removing a
    // member mid-circle is a judgement call, so that path raises a flag instead.
    var memberRows = await prisma.circleMember.findMany({ where: { circleId: circleId, isActive: true }, select: { userId: true } });
    var memberIds = memberRows.map(function (m) { return m.userId; });
    if (memberIds.length) {
      var clash = await prisma.block.findFirst({
        where: { OR: [
          { blockerId: myId, blockedId: { in: memberIds } },
          { blockedId: myId, blockerId: { in: memberIds } },
        ] },
      });
      if (clash) {
        return { error: 'We could not add you to this circle. We will find you another one.', code: 'BLOCKED_MEMBER' };
      }
    }

    // Join the circle
    var member = await prisma.circleMember.create({
      data: { circleId: circleId, userId: myId, alias: request.user.alias || 'Member' },
    });

    // Only /find advanced the stage, so a circle completed through the
    // suggestions button stayed in 'forming' forever and its voice stage
    // never became reachable.
    var total = await prisma.circleMember.count({ where: { circleId: circleId, isActive: true } });
    var advanced = false;
    if (total >= 4) await prisma.circle.updateMany({ where: { id: circleId, status: 'awaiting_replacement' }, data: { status: 'active' } });
    if (total >= 4) {
      var cNow = await prisma.circle.findUnique({ where: { id: circleId }, select: { stage: true } });
      if (cNow && cNow.stage === 'forming') {
        await prisma.circle.update({ where: { id: circleId }, data: { stage: 'chatting' } });
        advanced = true;
      }
    }
    // Goes to the people already in the circle, not the person who just joined.
    (async function () {
      try {
        var others = await prisma.circleMember.findMany({ where: { circleId: circleId, isActive: true, userId: { not: myId } }, select: { userId: true } });
        var ids = others.map(function (o) { return o.userId; });
        var me2 = await prisma.user.findUnique({ where: { id: myId }, select: { alias: true } });
        var who = me2 ? me2.alias : 'Someone';
        if (total >= 4) {
          await notifyMany(ids.concat([myId]), 'circle_complete', 'Your circle is complete', 'All four of you are in. Time to say hello.', { circleId: circleId, screen: 'circle' });
        } else {
          await notifyMany(ids, 'circle_joined', who + ' joined your circle', 'You are now ' + total + ' of 4.', { circleId: circleId, screen: 'circle' });
        }
      } catch (e) {}
    })();

    return { status: 'joined', member: member, members: total, complete: total >= 4, advanced: advanced };
  });

  // ═══ Leave a circle (with an optional goodbye) ═══
  // The place is offered to someone new and the leaver can never rejoin this circle.
  // Their messages stay; their selfie is removed; circle games drop them automatically.
  app.post('/:id/leave', { preHandler: [app.authenticate] }, async (request, reply) => {
    var circleId = request.params.id, me = request.user.id;
    var member = await prisma.circleMember.findFirst({ where: { circleId: circleId, userId: me, isActive: true } });
    if (!member) return reply.code(404).send({ error: 'You are not in this circle.' });
    var goodbye = String((request.body || {}).goodbye || '').replace(/\s+/g, ' ').trim().slice(0, 280);
    var circle = await prisma.circle.findUnique({ where: { id: circleId }, select: { stage: true, createdBy: true } });
    var u = await prisma.user.findUnique({ where: { id: me }, select: { alias: true } });
    var who = (u && u.alias) || member.alias || 'A member';
    await prisma.circleMember.update({ where: { id: member.id }, data: { isActive: false, selfiePhoto: null } });
    var rest = await prisma.circleMember.findMany({ where: { circleId: circleId, isActive: true }, orderBy: { joinedAt: 'asc' }, select: { userId: true } });
    var data = {};
    if (!rest.length) data.isActive = false;                                   // nobody left
    else {
      if (circle && circle.stage !== 'forming') data.status = 'awaiting_replacement';   // matching refills it
      if (circle && circle.createdBy === me) data.createdBy = rest[0].userId;  // naming rights pass on
    }
    if (Object.keys(data).length) await prisma.circle.update({ where: { id: circleId }, data: data });
    if (rest.length) {
      await prisma.message.create({ data: { circleId: circleId, senderId: me, type: 'system', content: who + ' has left the circle.' + (goodbye ? ' Their goodbye: \u201C' + goodbye + '\u201D' : '') } });
      notifyMany(rest.map(function (r) { return r.userId; }), 'circle_left', who + ' has left your circle', goodbye ? '\u201C' + goodbye + '\u201D' : 'We\u2019ll find someone new to take their place.', { circleId: circleId, screen: 'circle', tab: 'chat' }).catch(function () {});
    }
    return { status: 'left', message: 'You have left the circle.' };
  });

  // ═══ Circle flow status ═══
  app.get('/:id/status', { preHandler: [app.authenticate] }, async (request) => {
    return await getCircleStatus(request.params.id, request.user.id);
  });

  // ═══ Opt in to voice stage ═══
  app.post('/:id/voice-optin', { preHandler: [app.authenticate] }, async (request) => {
    var circleId = request.params.id;
    var member = await prisma.circleMember.findFirst({ where: { circleId: circleId, userId: request.user.id } });
    if (!member) return { error: 'Not a member' };
    await prisma.circleMember.update({ where: { id: member.id }, data: { voiceOptIn: true } });
    var members = await prisma.circleMember.findMany({ where: { circleId: circleId, isActive: true } });
    var allIn = members.length > 0 && members.every(function(m) { return m.voiceOptIn; });
    if (allIn) {
      var cV = await prisma.circle.findUnique({ where: { id: circleId }, select: { stage: true } });
      await prisma.circle.update({
        where: { id: circleId },
        data: isBefore(cV && cV.stage, 'voice') ? { voiceStageOpen: true, stage: 'voice' } : { voiceStageOpen: true },
      });
      return { status: 'voice_open', message: 'Everyone opted in — voice stage is now open!', allIn: true };
    }
    var optedIn = members.filter(function(m) { return m.voiceOptIn; }).length;
    return { status: 'waiting', message: 'Waiting for all members to open this stage (' + optedIn + '/' + members.length + ')', allIn: false };
  });

  // ═══ Increment message counts ═══
  app.post('/:id/count', { preHandler: [app.authenticate] }, async (request) => {
    var circleId = request.params.id;
    var type = request.body.type;
    var member = await prisma.circleMember.findFirst({ where: { circleId: circleId, userId: request.user.id } });
    if (!member) return { error: 'Not a member' };
    var field = type === 'voice' ? 'voiceCount' : 'textCount';
    var data = {}; data[field] = { increment: 1 };
    var updated = await prisma.circleMember.update({ where: { id: member.id }, data: data });
    var members = await prisma.circleMember.findMany({ where: { circleId: circleId, isActive: true } });
    var allQualified = members.length > 0 && members.every(function(m) { return m.textCount >= 3 && m.voiceCount >= 3; });
    if (allQualified) {
      var cC = await prisma.circle.findUnique({ where: { id: circleId }, select: { stage: true } });
      await prisma.circle.update({
        where: { id: circleId },
        data: isBefore(cC && cC.stage, 'reveal') ? { revealReady: true, stage: 'reveal' } : { revealReady: true },
      });
    }
    return { textCount: updated.textCount, voiceCount: updated.voiceCount, revealReady: allQualified };
  });

  // ═══ Submit selfie for circle reveal ═══
  app.post('/:id/selfie', { preHandler: [app.authenticate] }, async (request) => {
    var circleId = request.params.id;
    var photo = request.body.photo;
    if (!photo) return { error: 'photo required' };
    var member = await prisma.circleMember.findFirst({ where: { circleId: circleId, userId: request.user.id } });
    if (!member) return { error: 'Not a member' };
    // Model B: revealing your live selfie unlocks the circle for YOU immediately.
    await prisma.circleMember.update({ where: { id: member.id }, data: { selfiePhoto: photo, revealDecision: 'reveal' } });
    // Lock the selfie to the user's profile as the anti-fake reference (only set once — never overwritten).
    var u = await prisma.user.findUnique({ where: { id: request.user.id }, select: { circleSelfie: true, displayPhoto: true } });
    var profileData = {};
    if (!u || !u.circleSelfie) profileData.circleSelfie = photo;           // locked reference, set once
    if (!u || !u.displayPhoto) profileData.displayPhoto = photo;           // default display pic (updatable later)
    if (Object.keys(profileData).length) await prisma.user.update({ where: { id: request.user.id }, data: profileData });
    // Count how many have now revealed (for a nice notification), but don't gate on it.
    var members = await prisma.circleMember.findMany({ where: { circleId: circleId, isActive: true } });
    var revealedCount = members.filter(function(m) { return m.selfiePhoto; }).length;
    var allRevealed = revealedCount === members.length;
    // Nothing else set the connected stage for circles - the strip showed it
    // as the final step but the circle sat on reveal forever.
    if (allRevealed) await prisma.circle.update({ where: { id: circleId }, data: { revealedAt: new Date(), stage: 'connected' } });
    // Only people who have already revealed are told - anyone who has not
    // cannot see the photo anyway, and nudging them would be pressure.
    (async function () {
      try {
        var seen = members.filter(function (m) { return m.selfiePhoto && m.userId !== request.user.id; }).map(function (m) { return m.userId; });
        if (!seen.length) return;
        var meR = await prisma.user.findUnique({ where: { id: request.user.id }, select: { alias: true } });
        var whoR = meR ? meR.alias : 'Someone';
        await notifyMany(seen, 'circle_reveal', whoR + ' has revealed', allRevealed ? 'Everyone in your circle has now shared a selfie.' : 'You can see them in your circle.', { circleId: circleId, screen: 'circle' });
      } catch (e) {}
    })();

    return { status: 'revealed', revealedCount: revealedCount, total: members.length, allRevealed: allRevealed, message: 'You revealed! You can now see everyone else who has revealed.' };
  });

  // ═══ Get circle reveal photos ═══
  app.get('/:id/reveal', { preHandler: [app.authenticate] }, async (request) => {
    var circleId = request.params.id;
    var members = await prisma.circleMember.findMany({ where: { circleId: circleId, isActive: true } });
    var me = members.find(function(m) { return m.userId === request.user.id; });
    var iRevealed = !!(me && me.selfiePhoto);
    var revealedMembers = members.filter(function(m) { return m.selfiePhoto; });
    if (!iRevealed) {
      return { ready: false, iRevealed: false, revealedCount: revealedMembers.length, total: members.length, message: 'Reveal your selfie to see everyone who has revealed.' };
    }
    // I've revealed — show everyone else who has also revealed.
    return { ready: true, iRevealed: true, revealedCount: revealedMembers.length, total: members.length, photos: revealedMembers.map(function(m) { return { userId: m.userId, alias: m.alias, photo: m.selfiePhoto }; }) };
  });

  // ═══ Decline to reveal ═══
  app.post('/:id/decline-reveal', { preHandler: [app.authenticate] }, async (request) => {
    var circleId = request.params.id;
    var member = await prisma.circleMember.findFirst({ where: { circleId: circleId, userId: request.user.id } });
    if (!member) return { error: 'Not a member' };
    await prisma.circleMember.update({ where: { id: member.id }, data: { revealDecision: 'decline' } });
    return { status: 'declined', message: 'You declined to reveal. The group will vote on whether to keep you or find a replacement.' };
  });

  // ═══ Vote to keep or replace ═══
  app.post('/:id/vote', { preHandler: [app.authenticate] }, async (request) => {
    var circleId = request.params.id;
    var targetUserId = request.body.targetUserId;
    var vote = request.body.vote;
    if (!targetUserId || !vote) return { error: 'targetUserId and vote required' };
    var voter = await prisma.circleMember.findFirst({ where: { circleId: circleId, userId: request.user.id, isActive: true }, select: { id: true } });
    if (!voter) return { error: 'You are not in this circle.' };
    await prisma.circleVote.upsert({
      where: { circleId_targetUserId_voterUserId: { circleId: circleId, targetUserId: targetUserId, voterUserId: request.user.id } },
      update: { vote: vote },
      create: { circleId: circleId, targetUserId: targetUserId, voterUserId: request.user.id, vote: vote },
    });
    var members = await prisma.circleMember.findMany({ where: { circleId: circleId, isActive: true } });
    var voters = members.filter(function(m) { return m.userId !== targetUserId; });
    var votes = await prisma.circleVote.findMany({ where: { circleId: circleId, targetUserId: targetUserId } });
    var keepVotes = votes.filter(function(v) { return v.vote === 'keep'; }).length;
    var replaceVotes = votes.filter(function(v) { return v.vote === 'replace'; }).length;
    var allVoted = votes.length >= voters.length;
    if (allVoted) {
      if (keepVotes >= replaceVotes) {
        await prisma.circleMember.updateMany({ where: { circleId: circleId, userId: targetUserId }, data: { revealDecision: 'kept' } });
        return { status: 'kept', message: 'The group voted to keep the member.', keepVotes: keepVotes, replaceVotes: replaceVotes };
      } else {
        await prisma.circleMember.updateMany({ where: { circleId: circleId, userId: targetUserId }, data: { isActive: false, selfiePhoto: null } });
        await prisma.circle.update({ where: { id: circleId }, data: { status: 'awaiting_replacement' } });
        return { status: 'replaced', message: 'The group voted to replace the member. Finding a new member...', keepVotes: keepVotes, replaceVotes: replaceVotes };
      }
    }
    return { status: 'vote_recorded', message: 'Vote recorded (' + votes.length + '/' + voters.length + ')', keepVotes: keepVotes, replaceVotes: replaceVotes };
  });

  // ═══ Find or start a circle (seeded model) ═══
  // A circle is anchored by its first member. New people join a forming circle
  // if they score >= 40% against that anchor; otherwise they anchor a new one.
  // Nobody is left with nothing, and each new anchor grows the pool for others.
  app.post('/find', { preHandler: [app.authenticate] }, async (request) => {
    var myId = request.user.id;
    var CIRCLE_SIZE = 4;
    var FLOOR = 40;

    var me = await prisma.user.findUnique({
      where: { id: myId },
      select: { plan: true, planExpiresAt: true, matchVector: true, connectionType: true, alias: true, county: true },
    });
    if (!me || !me.matchVector || !me.matchVector.answers) {
      return { error: 'Complete your 25 questions first so we can match you.', code: 'NO_ANSWERS' };
    }

    var plan = me.plan || 'free';
    if (me.planExpiresAt && me.planExpiresAt < new Date()) plan = 'free';
    var limits = getLimits(plan);
    if (limits.circles === 0) {
      return { error: 'Your plan does not include friend circles. Upgrade to Explorer or Inner Circle.', code: 'PLAN_LIMIT' };
    }
    if (limits.circles !== -1) {
      var mine = await prisma.circleMember.count({ where: { userId: myId, isActive: true } });
      if (mine >= limits.circles) {
        return { error: 'You have reached your friend circle limit (' + limits.circles + ' on ' + plan + ' plan).', code: 'PLAN_LIMIT' };
      }
    }

    var blockRows = await prisma.block.findMany({
      where: { OR: [{ blockerId: myId }, { blockedId: myId }] },
      select: { blockerId: true, blockedId: true },
    });
    var blockedIds = blockRows.map(function (b) { return b.blockerId === myId ? b.blockedId : b.blockerId; });
    // Circles you were ever in (including ones you left) are never offered again.
    var pastRows = await prisma.circleMember.findMany({ where: { userId: myId }, select: { circleId: true } });
    var pastIds = pastRows.map(function (p) { return p.circleId; });

    var forming = await prisma.circle.findMany({
      where: { isActive: true, OR: [{ stage: 'forming' }, { status: 'awaiting_replacement' }] },   // forming circles, and circles with a place to refill
      include: { members: { where: { isActive: true }, orderBy: { joinedAt: 'asc' } } },
    });

    var toArr = function (m) {
      return Object.keys(m).map(function (k) { return { questionId: k, answer: m[k].answer || m[k] }; });
    };
    var myAnswers = toArr(me.matchVector.answers);
    var best = null;

    for (var c of forming) {
      if (c.members.length >= CIRCLE_SIZE) continue;
      if (c.members.some(function (m) { return m.userId === myId; }) || pastIds.indexOf(c.id) !== -1) continue;
      if (c.members.some(function (m) { return blockedIds.indexOf(m.userId) !== -1; })) continue;
      // A Near Me circle only takes people from the county it was anchored in.
      if (c.nearMe && c.county && c.county !== me.county) continue;
      // Score against every member who has answers, not just the first. A circle
      // whose earliest member never finished onboarding would otherwise be
      // permanently unjoinable (Trippy Gang was exactly this).
      if (!c.members.length) continue;
      var rows = await prisma.user.findMany({
        where: { id: { in: c.members.map(function (m) { return m.userId; }) } },
        select: { id: true, matchVector: true },
      });
      var scores = [];
      for (var r of rows) {
        if (!r.matchVector || !r.matchVector.answers) continue;
        scores.push(calculateMatchScore(myAnswers, toArr(r.matchVector.answers), me.connectionType || 'all').overall);
      }
      var scorable = scores.length;
      if (!scorable) continue;
      var score = Math.round(scores.reduce(function (a, b) { return a + b; }, 0) / scorable);
      if (score >= FLOOR && (!best || score > best.score)) best = { circle: c, score: score };
    }

    if (best) {
      await prisma.circleMember.create({
        data: { circleId: best.circle.id, userId: myId, alias: me.alias || 'Member' },
      });
      var count = best.circle.members.length + 1;
      // Nothing else moves a circle out of 'forming' - the journey starts here.
      if (count >= CIRCLE_SIZE) {
        // A refilled circle keeps its stage; a new one starts chatting.
        await prisma.circle.update({ where: { id: best.circle.id }, data: best.circle.stage === 'forming' ? { stage: 'chatting', status: 'active' } : { status: 'active' } });
      }
      return {
        status: 'joined', circleId: best.circle.id, members: count,
        complete: count >= CIRCLE_SIZE, matchScore: best.score,
        message: count >= CIRCLE_SIZE ? 'Your circle is complete!' : 'Joined a forming circle (' + count + ' of ' + CIRCLE_SIZE + ').',
      };
    }

    var created = await prisma.circle.create({ data: { stage: 'forming', createdBy: myId } });
    await prisma.circleMember.create({
      data: { circleId: created.id, userId: myId, alias: me.alias || 'Member' },
    });
    return {
      status: 'anchored', circleId: created.id, members: 1, complete: false,
      message: 'You are first in your circle. We will add compatible people as they join.',
    };
  });


  // ═══ Forming circles this user could join ═══
  // Discovery without conscription: we surface circles you fit, you choose.
  app.get('/suggestions', { preHandler: [app.authenticate] }, async (request) => {
    var myId = request.user.id;
    var CIRCLE_SIZE = 4;
    var FLOOR = 40;

    var me = await prisma.user.findUnique({
      where: { id: myId },
      select: { plan: true, planExpiresAt: true, matchVector: true, connectionType: true, county: true },
    });
    if (!me || !me.matchVector || !me.matchVector.answers) return { suggestions: [], code: 'NO_ANSWERS' };

    var plan = me.plan || 'free';
    if (me.planExpiresAt && me.planExpiresAt < new Date()) plan = 'free';
    var limits = getLimits(plan);
    if (limits.circles === 0) return { suggestions: [], code: 'PLAN_LIMIT' };
    if (limits.circles !== -1) {
      var mine = await prisma.circleMember.count({ where: { userId: myId, isActive: true } });
      if (mine >= limits.circles) return { suggestions: [], code: 'PLAN_LIMIT', atLimit: true };
    }

    var blockRows = await prisma.block.findMany({
      where: { OR: [{ blockerId: myId }, { blockedId: myId }] },
      select: { blockerId: true, blockedId: true },
    });
    var blockedIds = blockRows.map(function (b) { return b.blockerId === myId ? b.blockedId : b.blockerId; });
    // Circles you were ever in (including ones you left) are never offered again.
    var pastRows = await prisma.circleMember.findMany({ where: { userId: myId }, select: { circleId: true } });
    var pastIds = pastRows.map(function (p) { return p.circleId; });

    var forming = await prisma.circle.findMany({
      where: { isActive: true, OR: [{ stage: 'forming' }, { status: 'awaiting_replacement' }] },   // forming circles, and circles with a place to refill
      include: { members: { where: { isActive: true }, orderBy: { joinedAt: 'asc' }, include: { user: { select: { id: true, alias: true, avatarEmoji: true, avatarColour: true, trustScore: true, matchVector: true, area: true, shareLocation: true } } } } },
    });

    var toArr = function (m) {
      return Object.keys(m).map(function (k) { return { questionId: k, answer: m[k].answer || m[k] }; });
    };
    var myAnswers = toArr(me.matchVector.answers);
    var out = [];

    for (var c of forming) {
      if (!c.members.length || c.members.length >= CIRCLE_SIZE) continue;
      if (c.members.some(function (m) { return m.userId === myId; }) || pastIds.indexOf(c.id) !== -1) continue;
      if (c.members.some(function (m) { return blockedIds.indexOf(m.userId) !== -1; })) continue;
      // A Near Me circle only takes people from the county it was anchored in.
      if (c.nearMe && c.county && c.county !== me.county) continue;
      var scores = [];
      for (var m2 of c.members) {
        var mv = m2.user && m2.user.matchVector ? m2.user.matchVector.answers : null;
        if (!mv) continue;
        scores.push(calculateMatchScore(myAnswers, toArr(mv), me.connectionType || 'all').overall);
      }
      if (!scores.length) continue;
      var avg = Math.round(scores.reduce(function (a, b) { return a + b; }, 0) / scores.length);
      if (avg < FLOOR) continue;
      out.push({
        circleId: c.id,
        name: c.name,
        memberCount: c.members.length,
        spacesLeft: CIRCLE_SIZE - c.members.length,
        score: avg,
        members: c.members.map(function (m3) {
          return { id: m3.user.id, alias: m3.user.alias, avatarEmoji: m3.user.avatarEmoji, avatarColour: m3.user.avatarColour, trustScore: m3.user.trustScore, area: m3.user.shareLocation ? (m3.user.area || null) : null };
        }),
      });
    }

    out.sort(function (a, b) { return b.score - a.score; });
    return { suggestions: out, plan: plan };
  });


  // ═══ Name the circle ═══
  // The anchor names it, and only while forming - once four people are in,
  // the name belongs to the group and stops moving.
  app.post('/:id/name', { preHandler: [app.authenticate] }, async (request) => {
    var circleId = request.params.id;
    var name = typeof (request.body || {}).name === 'string' ? request.body.name.trim() : '';
    if (!name) return { error: 'Give your circle a name.' };
    if (name.length > 40) return { error: 'That name is too long (40 characters max).' };
    var c = await prisma.circle.findUnique({
      where: { id: circleId },
      include: { members: { where: { isActive: true } } },
    });
    if (!c) return { error: 'Circle not found.' };
    if (c.createdBy !== request.user.id) return { error: 'Only the person who started this circle can name it.', code: 'NOT_ANCHOR' };
    if (c.stage !== 'forming' || c.members.length >= 4) return { error: 'Your circle is complete, so its name is now fixed.', code: 'LOCKED' };
    var updated = await prisma.circle.update({ where: { id: circleId }, data: { name: name } });
    return { status: 'saved', name: updated.name };
  });


  // ═══ Near Me ═══
  // Same rules as naming: the anchor decides, and only while forming. Set
  // after creation rather than at it, so a circle that is not filling can be
  // opened up again.
  app.post('/:id/near-me', { preHandler: [app.authenticate] }, async (request) => {
    var circleId = request.params.id;
    var on = (request.body || {}).nearMe === true;
    var c = await prisma.circle.findUnique({
      where: { id: circleId },
      include: { members: { where: { isActive: true } } },
    });
    if (!c) return { error: 'Circle not found.' };
    if (c.createdBy !== request.user.id) return { error: 'Only the person who started this circle can change this.', code: 'NOT_ANCHOR' };
    if (c.stage !== 'forming' || c.members.length >= 4) return { error: 'Your circle is complete, so this can no longer change.', code: 'LOCKED' };

    if (!on) {
      var opened = await prisma.circle.update({ where: { id: circleId }, data: { nearMe: false, county: null } });
      return { status: 'saved', nearMe: false, county: null };
    }

    var me = await prisma.user.findUnique({ where: { id: request.user.id }, select: { county: true } });
    if (!me || !me.county) {
      return { error: 'Set your location first so we know which area to match on.', code: 'NO_COUNTY' };
    }
    // Snapshot the county so the circle's catchment does not move if the
    // anchor later changes where they live.
    var updated = await prisma.circle.update({ where: { id: circleId }, data: { nearMe: true, county: me.county } });
    return { status: 'saved', nearMe: true, county: updated.county };
  });

  // ═══ Delete a circle you started and are still alone in ═══
  app.delete('/:id', { preHandler: [app.authenticate] }, async (request) => {
    var circleId = request.params.id;
    var c = await prisma.circle.findUnique({
      where: { id: circleId },
      include: { members: { where: { isActive: true } } },
    });
    if (!c) return { error: 'Circle not found.' };
    if (c.createdBy !== request.user.id) return { error: 'Only the person who started this circle can delete it.', code: 'NOT_ANCHOR' };
    // Once someone else has joined it is their circle too.
    if (c.members.length > 1) return { error: 'Other people have joined, so this circle can no longer be deleted.', code: 'NOT_EMPTY' };
    await prisma.message.deleteMany({ where: { circleId: circleId } });
    await prisma.circleMember.deleteMany({ where: { circleId: circleId } });
    await prisma.circle.delete({ where: { id: circleId } });
    return { status: 'deleted' };
  });


  // ═══ Circle theme icon ═══
  // Anchor only, but unlike the name this stays changeable at any stage - a
  // name is the circle's identity, an icon is decoration, and a group that
  // turns out to be a football circle should be able to say so.
  var ICON_KEYS = ['friends','adventures','coffee','sports','gaming','movies','music','learning','fitness','travel','food','culture','mindfulness','arts','nature','pets','city','ideas','professional','community','photography','beach','campfire','exploration','socialising','growth','animals','crew'];
  app.post('/:id/thumbnail', { preHandler: [app.authenticate] }, async (request) => {
    var circleId = request.params.id;
    var key = typeof (request.body || {}).thumbnail === 'string' ? request.body.thumbnail.trim() : '';
    if (key !== '' && ICON_KEYS.indexOf(key) === -1) return { error: 'Unknown icon.' };
    var c = await prisma.circle.findUnique({ where: { id: circleId }, select: { createdBy: true } });
    if (!c) return { error: 'Circle not found.' };
    if (c.createdBy !== request.user.id) return { error: 'Only the person who started this circle can change its icon.', code: 'NOT_ANCHOR' };
    var updated = await prisma.circle.update({ where: { id: circleId }, data: { thumbnail: key === '' ? null : key } });
    return { status: 'saved', thumbnail: updated.thumbnail };
  });

}
module.exports = circleRoutes;
