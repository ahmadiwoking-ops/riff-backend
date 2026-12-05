const prisma = require('../db');
const { getLimits } = require('./plan-limits');

const TRIAL_MS = 7 * 24 * 60 * 60 * 1000;

// Same rules as POST /api/messages/connect: expired plan counts as free; a free
// plan past its 7-day trial cannot start or accept new connections; otherwise
// ACTIVE connections must be below the plan limit (-1 = unlimited).
// Returns a Set of the ids that can take a NEW deep connection right now.
async function usersWithFreeSlot(ids) {
  ids = Array.from(new Set((ids || []).filter(Boolean)));
  if (!ids.length) return new Set();
  var users = await prisma.user.findMany({ where: { id: { in: ids } }, select: { id: true, plan: true, planExpiresAt: true, createdAt: true } });
  var conns = await prisma.connection.findMany({ where: { isActive: true, OR: [{ userAId: { in: ids } }, { userBId: { in: ids } }] }, select: { userAId: true, userBId: true } });
  var count = {};
  conns.forEach(function (c) {
    if (ids.indexOf(c.userAId) !== -1) count[c.userAId] = (count[c.userAId] || 0) + 1;
    if (ids.indexOf(c.userBId) !== -1) count[c.userBId] = (count[c.userBId] || 0) + 1;
  });
  var ok = new Set();
  users.forEach(function (u) {
    var plan = u.plan || 'free';
    if (u.planExpiresAt && new Date(u.planExpiresAt) < new Date()) plan = 'free';
    var limit = getLimits(plan).deepConnections;
    if (limit === 0) return;
    if (plan === 'free' && Date.now() - new Date(u.createdAt).getTime() > TRIAL_MS) return;
    if (limit !== -1 && (count[u.id] || 0) >= limit) return;
    ok.add(u.id);
  });
  return ok;
}

module.exports = { usersWithFreeSlot };
