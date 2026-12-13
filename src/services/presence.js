// Online status, last active, typing and read receipts for Deep Connection and
// Friend Circle chats (not AI personas).
//
// Online: every signed-in request calls touch(). The time is kept in memory and
// written to User.lastActiveAt at most once a minute per person, so polling does
// not load the database. Online = active in the last 60 seconds.
// Typing: the chat screens poll with ?typing=1 while the person is typing; that
// lasts 7 seconds (the polls are every 4-5 seconds).
// Seen: Deep Connection uses ConnectionRead.readAt, Friend Circle uses
// CircleMember.lastReadAt, both already updated when a chat is open.
// Privacy: User.showActivity. Someone who turns it off is shown to nobody and
// sees nobody else's status (like WhatsApp).
// In memory, so this assumes one server instance (as match-nudge already does).
const prisma = require('../db');

const ONLINE_MS = 60 * 1000;
const WRITE_MS = 60 * 1000;
const TYPING_MS = 7 * 1000;
const RECENT_MS = 24 * 60 * 60 * 1000;

const lastSeen = new Map();   // userId -> ms of last signed-in request
const lastWrite = new Map();  // userId -> ms of last lastActiveAt write
const typing = new Map();     // 'c:<connectionId>' | 'g:<circleId>' -> Map(userId -> expires ms)

function touch(userId, now) {
  if (!userId) return;
  now = now || Date.now();
  lastSeen.set(userId, now);
  if (now - (lastWrite.get(userId) || 0) < WRITE_MS) return;
  lastWrite.set(userId, now);
  // Raw update so User.updatedAt is not changed by simply being online.
  prisma.$executeRaw`UPDATE "User" SET "lastActiveAt" = ${new Date(now)} WHERE "id" = ${userId}`.catch(function () {});
}

function seenMs(user) {
  var mem = lastSeen.get(user.id) || 0;
  var db = user.lastActiveAt ? new Date(user.lastActiveAt).getTime() : 0;
  return Math.max(mem, db);
}
function status(user, now) {
  var t = seenMs(user);
  return { online: t > 0 && now - t < ONLINE_MS, lastActiveAt: t > 0 && now - t < RECENT_MS ? new Date(t) : null };
}
function setTyping(key, userId, now) {
  if (!typing.has(key)) typing.set(key, new Map());
  typing.get(key).set(userId, (now || Date.now()) + TYPING_MS);
}
function isTyping(key, userId, now) {
  var m = typing.get(key);
  if (!m) return false;
  var exp = m.get(userId);
  if (!exp) return false;
  if (exp < (now || Date.now())) { m.delete(userId); if (!m.size) typing.delete(key); return false; }
  return true;
}
function stopTyping(key, userId) { var m = typing.get(key); if (m) { m.delete(userId); if (!m.size) typing.delete(key); } }
// Called when someone turns their status off: forget them straight away.
function clearUser(userId) {
  lastSeen.delete(userId);
  typing.forEach(function (m, key) { m.delete(userId); if (!m.size) typing.delete(key); });
}
var shows = function (u) { return !!u && u.showActivity !== false; };

// Deep Connection: the other person's status, or null when either side has it
// off or the connection has ended.
async function forConnection(conn, connectionId, me, wantsTyping) {
  if (!conn || conn.isActive === false) return null;
  var now = Date.now();
  var otherId = conn.userAId === me ? conn.userBId : conn.userAId;
  var users = await prisma.user.findMany({ where: { id: { in: [me, otherId] } }, select: { id: true, showActivity: true, lastActiveAt: true } });
  var mine = users.find(function (u) { return u.id === me; });
  var theirs = users.find(function (u) { return u.id === otherId; });
  var key = 'c:' + connectionId;
  if (!shows(mine)) return null;
  if (wantsTyping) setTyping(key, me, now); else stopTyping(key, me);
  if (!shows(theirs)) return null;
  var read = await prisma.connectionRead.findUnique({ where: { connectionId_userId: { connectionId: connectionId, userId: otherId } } });
  var st = status(theirs, now);
  return { online: st.online, lastActiveAt: st.lastActiveAt, typing: isTyping(key, otherId, now), seenAt: read ? read.readAt : null };
}

// Friend Circle: who is online, who is typing, and who has seen my latest message.
async function forCircle(circleId, me, wantsTyping) {
  var now = Date.now();
  var members = await prisma.circleMember.findMany({ where: { circleId: circleId, isActive: true }, select: { userId: true, alias: true, lastReadAt: true, user: { select: { id: true, alias: true, showActivity: true, lastActiveAt: true } } } });
  var mine = members.find(function (m) { return m.userId === me; });
  var key = 'g:' + circleId;
  if (!mine || !shows(mine.user)) return null;
  if (wantsTyping) setTyping(key, me, now); else stopTyping(key, me);
  var others = members.filter(function (m) { return m.userId !== me && m.user && shows(m.user); });
  var name = function (m) { return (m.user && m.user.alias) || m.alias || 'Member'; };
  var myLast = await prisma.message.findFirst({ where: { circleId: circleId, senderId: me }, orderBy: { createdAt: 'desc' }, select: { createdAt: true } });
  return {
    online: others.filter(function (m) { return status(m.user, now).online; }).map(name),
    typing: others.filter(function (m) { return isTyping(key, m.userId, now); }).map(name),
    seenBy: myLast ? others.filter(function (m) { return m.lastReadAt && new Date(m.lastReadAt) >= new Date(myLast.createdAt); }).map(name) : [],
  };
}

module.exports = { touch, forConnection, forCircle, clearUser, ONLINE_MS, TYPING_MS };
