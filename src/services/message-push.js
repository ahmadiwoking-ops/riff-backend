// Push notifications for ordinary chat messages (Deep Connection and Friend Circle).
// Before this, only the first message of a new connection sent a notification.
//
// Not sent to someone who has that chat open right now (their read time was updated in
// the last 20 seconds - the chat screens mark it read every few seconds). At most one
// notification per person per chat per minute, so a busy group chat doesn't flood phones.
// Governed by the "New messages" toggle (push.js maps both types to newMessages).
// In memory: assumes one server instance, as presence and match-nudge already do.
const prisma = require('../db');
const { notify } = require('./push');

const VIEWING_MS = 20 * 1000;
const GAP_MS = 60 * 1000;
const last = new Map();   // 'userId|chatId' -> ms

function preview(type, content) {
  if (type === 'voice') return '\uD83C\uDFA4 Voice message';
  if (type === 'photo') return '\uD83D\uDCF7 Photo';
  const t = String(content || '').replace(/\s+/g, ' ').trim();
  return t.length > 110 ? t.slice(0, 107) + '\u2026' : t;
}
function due(userId, chatId, now) {
  const k = userId + '|' + chatId;
  if (now - (last.get(k) || 0) < GAP_MS) return false;
  last.set(k, now);
  if (last.size > 20000) last.clear();
  return true;
}

async function notifyNewMessage(msg, senderId, opts) {
  try {
    if (!msg || ['system', 'game', 'bot_goodbye'].indexOf(msg.type) !== -1) return;
    const now = Date.now();
    const sender = await prisma.user.findUnique({ where: { id: senderId }, select: { alias: true } });
    const who = (sender && sender.alias) || 'Someone';
    const text = preview(msg.type, msg.content);
    if (msg.connectionId && !msg.circleId) {
      if (opts && opts.firstMessage) return;   // "said hello" already covers the first one
      const c = await prisma.connection.findUnique({ where: { id: msg.connectionId }, select: { userAId: true, userBId: true, isActive: true, compatScore: true } });
      if (!c || c.isActive === false) return;
      const to = c.userAId === senderId ? c.userBId : c.userAId;
      const read = await prisma.connectionRead.findUnique({ where: { connectionId_userId: { connectionId: msg.connectionId, userId: to } } });
      if (read && now - new Date(read.readAt).getTime() < VIEWING_MS) return;
      if (!due(to, msg.connectionId, now)) return;
      await notify(to, 'new_message', who, text, { screen: 'deep', connectionId: msg.connectionId, matchId: senderId, alias: who, score: Math.round(c.compatScore || 50) });
    } else if (msg.circleId) {
      const circle = await prisma.circle.findUnique({ where: { id: msg.circleId }, select: { name: true } });
      const members = await prisma.circleMember.findMany({ where: { circleId: msg.circleId, isActive: true }, select: { userId: true, lastReadAt: true } });
      const title = (circle && circle.name) || 'Your Circle';
      for (const m of members) {
        if (m.userId === senderId) continue;
        if (m.lastReadAt && now - new Date(m.lastReadAt).getTime() < VIEWING_MS) continue;
        if (!due(m.userId, msg.circleId, now)) continue;
        await notify(m.userId, 'circle_message', title, who + ': ' + text, { screen: 'circle', circleId: msg.circleId, tab: 'chat' });
      }
    }
  } catch (e) { /* a notification must never break sending a message */ }
}

module.exports = { notifyNewMessage, preview };
