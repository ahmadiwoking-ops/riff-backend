// Replies and emoji reactions for Deep Connection and Friend Circle chats.
// A reply stores replyToId on the new message; the chat responses add a short preview of
// the message being replied to. Reactions: one per person per message (tap the same emoji
// again to remove it, or another to change it), shown with who reacted.
const prisma = require('../db');

const EMOJI = ['\uD83D\uDC4D', '\u2764\uFE0F', '\uD83D\uDE02', '\uD83D\uDE2E', '\uD83D\uDE22', '\uD83D\uDE4F'];

// Only accept a reply to a message in the same chat.
async function validReply(id, connectionId, circleId) {
  if (!id || typeof id !== 'string' || id.length > 40) return null;
  const m = await prisma.message.findUnique({ where: { id: id }, select: { connectionId: true, circleId: true } });
  if (!m) return null;
  if (circleId ? m.circleId !== circleId : m.connectionId !== connectionId || !connectionId) return null;
  return id;
}

// What a reply shows of the original: text only, never a voice file or photo.
function preview(p) {
  let text;
  if (p.type === 'voice') text = '\uD83C\uDFA4 Voice message';
  else if (p.type === 'photo' || p.type === 'photo_locked') text = '\uD83D\uDCF7 Photo';
  else text = String(p.content || '').replace(/\s+/g, ' ').slice(0, 140);
  return { id: p.id, senderId: p.senderId, alias: (p.sender && p.sender.alias) || 'Member', text: text };
}

async function reactionsFor(ids, me) {
  if (!ids.length) return {};
  const rows = await prisma.messageReaction.findMany({ where: { messageId: { in: ids } }, orderBy: { createdAt: 'asc' } });
  if (!rows.length) return {};
  const users = await prisma.user.findMany({ where: { id: { in: Array.from(new Set(rows.map(function (r) { return r.userId; }))) } }, select: { id: true, alias: true } });
  const alias = {}; users.forEach(function (u) { alias[u.id] = u.alias || 'Member'; });
  const out = {};
  rows.forEach(function (r) {
    const list = out[r.messageId] = out[r.messageId] || [];
    let g = list.find(function (x) { return x.emoji === r.emoji; });
    if (!g) { g = { emoji: r.emoji, count: 0, people: [], mine: false }; list.push(g); }
    g.count++;
    g.people.push({ userId: r.userId, alias: alias[r.userId] || 'Member' });
    if (r.userId === me) g.mine = true;
  });
  return out;
}

// Add replyTo previews and reactions to a page of chat messages.
async function decorate(msgs, me) {
  if (!msgs || !msgs.length) return msgs;
  const replyIds = Array.from(new Set(msgs.map(function (m) { return m.replyToId; }).filter(Boolean)));
  const parents = replyIds.length ? await prisma.message.findMany({ where: { id: { in: replyIds } }, select: { id: true, type: true, content: true, senderId: true, sender: { select: { alias: true } } } }) : [];
  const pmap = {}; parents.forEach(function (p) { pmap[p.id] = preview(p); });
  const reacts = await reactionsFor(msgs.map(function (m) { return m.id; }), me);
  return msgs.map(function (m) {
    return Object.assign({}, m, {
      replyTo: m.replyToId ? (pmap[m.replyToId] || { id: m.replyToId, alias: '', text: 'Message no longer available' }) : null,
      reactions: reacts[m.id] || [],
    });
  });
}

// Toggle a reaction. Returns { reactions } for that message, or { status, error }.
async function react(messageId, me, emoji) {
  if (EMOJI.indexOf(emoji) === -1) return { status: 400, error: 'Pick one of the reaction emojis.' };
  const m = await prisma.message.findUnique({ where: { id: String(messageId || '') }, select: { id: true, type: true, connectionId: true, circleId: true } });
  if (!m) return { status: 404, error: 'Message not found.' };
  if (m.type === 'system') return { status: 400, error: 'You can\u2019t react to this.' };
  if (m.circleId) {
    const member = await prisma.circleMember.findFirst({ where: { circleId: m.circleId, userId: me, isActive: true }, select: { id: true } });
    if (!member) return { status: 403, error: 'You are not a member of this circle.' };
  } else if (m.connectionId) {
    const c = await prisma.connection.findUnique({ where: { id: m.connectionId }, select: { userAId: true, userBId: true, isActive: true } });
    if (!c || (c.userAId !== me && c.userBId !== me)) return { status: 403, error: 'You are not part of this chat.' };
    if (c.isActive === false) return { status: 400, error: 'This connection has ended.' };
  } else return { status: 403, error: 'You can\u2019t react to this.' };
  const key = { messageId_userId: { messageId: m.id, userId: me } };
  const existing = await prisma.messageReaction.findUnique({ where: key });
  if (existing && existing.emoji === emoji) await prisma.messageReaction.delete({ where: key });
  else await prisma.messageReaction.upsert({ where: key, update: { emoji: emoji, createdAt: new Date() }, create: { messageId: m.id, userId: me, emoji: emoji } });
  const r = await reactionsFor([m.id], me);
  return { reactions: r[m.id] || [] };
}

module.exports = { EMOJI, validReply, decorate, react };
