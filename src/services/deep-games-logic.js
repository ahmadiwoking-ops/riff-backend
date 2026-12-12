// Game rules for Deep Connection games (live chess, Brain Duel). Pure functions:
// no database access, so they can be tested on their own.
const { Chess } = require('chess.js');
const BANK = require('./brain-questions');

const CLOCK_MS = 10 * 60 * 1000;      // 10 minutes each
const INVITE_MS = 3 * 60 * 1000;      // chess invite lasts 3 minutes
const BRAIN_Q_MS = 45 * 1000;         // 45 seconds per question
const BRAIN_PLAN = { numbers: 4, logic: 4, words: 4, maths: 3 };   // 15 questions
const LEVEL_WEIGHT = { 1: 1, 2: 2, 3: 3 };

function shuffle(arr, rnd) {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); const t = a[i]; a[i] = a[j]; a[j] = t; }
  return a;
}

// Chess
function replay(moves) { const c = new Chess(); (moves || []).forEach(function (m) { c.move(m.san); }); return c; }
function turnOf(g) { return String(g.fen || '').split(' ')[1] === 'b' ? 'b' : 'w'; }
function liveClocks(g, now) {
  let w = g.whiteMs, b = g.blackMs;
  if (g.status === 'active' && g.turnStartedAt) {
    const el = Math.max(0, now - new Date(g.turnStartedAt).getTime());
    if (turnOf(g) === 'w') w -= el; else b -= el;
  }
  return { w: Math.max(0, w), b: Math.max(0, b) };
}
function startChess(g, rnd, now) {
  const creatorWhite = rnd() < 0.5;
  const other = g.playerIds.find(function (id) { return id !== g.createdBy; });
  return {
    status: 'active',
    whiteId: creatorWhite ? g.createdBy : other,
    blackId: creatorWhite ? other : g.createdBy,
    fen: new Chess().fen(), moves: [], whiteMs: CLOCK_MS, blackMs: CLOCK_MS,
    turnStartedAt: new Date(now),
  };
}
// The side to move has run out of time: returns the finishing update, else null.
function timeoutUpdate(g, now) {
  if (g.kind !== 'chess' || g.status !== 'active') return null;
  const cl = liveClocks(g, now);
  const t = turnOf(g);
  if ((t === 'w' ? cl.w : cl.b) > 0) return null;
  return { status: 'finished', result: 'timeout', winnerId: t === 'w' ? g.blackId : g.whiteId, whiteMs: cl.w, blackMs: cl.b, turnStartedAt: null };
}
function applyMove(g, userId, mv, now) {
  if (g.kind !== 'chess' || g.status !== 'active') return { error: 'This game is not in progress.' };
  const to = timeoutUpdate(g, now);
  if (to) return { update: to, timedOut: true };
  const mine = userId === g.whiteId ? 'w' : userId === g.blackId ? 'b' : null;
  if (!mine) return { error: 'You are not playing this game.' };
  if (turnOf(g) !== mine) return { error: 'It is not your turn.' };
  const c = replay(g.moves);
  const spec = { from: String(mv.from || ''), to: String(mv.to || '') };
  if (mv.promotion) spec.promotion = String(mv.promotion);
  let res;
  try { res = c.move(spec); } catch (e) { return { error: 'That move is not allowed.' }; }
  const cl = liveClocks(g, now);
  const upd = {
    fen: c.fen(),
    moves: (g.moves || []).concat([{ san: res.san, from: res.from, to: res.to, by: userId, at: now }]),
    whiteMs: cl.w, blackMs: cl.b, turnStartedAt: new Date(now),
  };
  let end = null;
  if (c.isCheckmate()) end = { result: 'checkmate', winnerId: userId };
  else if (c.isStalemate()) end = { result: 'stalemate', winnerId: null };
  else if (c.isThreefoldRepetition()) end = { result: 'repetition', winnerId: null };
  else if (c.isInsufficientMaterial()) end = { result: 'insufficient', winnerId: null };
  else if (c.isDraw()) end = { result: 'fifty_moves', winnerId: null };
  if (end) Object.assign(upd, end, { status: 'finished', turnStartedAt: null });
  return { update: upd, san: res.san };
}

// Brain Duel
function pickBrain(rnd) {
  const qs = [];
  Object.keys(BRAIN_PLAN).forEach(function (cat) {
    const pool = shuffle(BANK.filter(function (q) { return q.cat === cat; }), rnd);
    qs.push.apply(qs, pool.slice(0, BRAIN_PLAN[cat]));
  });
  qs.sort(function (a, b) { return a.level - b.level; });
  return { qs: qs.map(function (q) { return { id: q.id, order: shuffle(q.options.map(function (_, i) { return i; }), rnd) }; }), answers: {} };
}
const byId = {}; BANK.forEach(function (q) { byId[q.id] = q; });
// Questions as the app sees them: shuffled options, no answers.
function brainQuestions(state) {
  return state.qs.map(function (s, i) {
    const q = byId[s.id];
    return { index: i, cat: q.cat, level: q.level, text: q.text, options: s.order.map(function (k) { return q.options[k]; }) };
  });
}
function recordAnswer(state, userId, index, pick, ms) {
  const n = state.qs.length;
  index = Number(index);
  if (!(index >= 0 && index < n)) return { error: 'Unknown question.' };
  const a = state.answers[userId] || { picks: [], ms: [], doneAt: null };
  if (a.doneAt) return { error: 'You have already finished.' };
  if (index !== a.picks.length) return { state: state, ignored: true };   // answer questions in order, once each
  const p = Number(pick);
  a.picks.push(p >= 0 && p < state.qs[index].order.length ? p : -1);
  a.ms.push(Math.min(BRAIN_Q_MS, Math.max(0, Number(ms) || BRAIN_Q_MS)));
  if (a.picks.length === n) a.doneAt = Date.now();
  state.answers[userId] = a;
  return { state: state, done: !!a.doneAt };
}
function scoreBrain(state, userId) {
  const a = state.answers[userId];
  if (!a) return null;
  let right = 0, earned = 0, max = 0, speed = 0, totalMs = 0;
  const cats = {};
  state.qs.forEach(function (s, i) {
    const q = byId[s.id];
    const w = LEVEL_WEIGHT[q.level] || 1;
    max += w;
    cats[q.cat] = cats[q.cat] || { right: 0, total: 0 };
    cats[q.cat].total++;
    const ms = a.ms[i] == null ? BRAIN_Q_MS : a.ms[i];
    totalMs += ms;
    const ok = a.picks[i] >= 0 && s.order[a.picks[i]] === q.answer;
    if (ok) { right++; earned += w; cats[q.cat].right++; speed += 1 - ms / BRAIN_Q_MS; }
  });
  const pct = max ? earned / max : 0;
  const speedRatio = right ? speed / right : 0;
  // Just-for-fun IQ-style estimate from weighted accuracy plus a little for speed. Not a real IQ test.
  const estimate = Math.max(70, Math.min(145, Math.round(80 + 60 * pct + 5 * speedRatio)));
  return { right: right, total: state.qs.length, totalMs: totalMs, categories: cats, estimate: estimate, done: !!a.doneAt };
}
// Review after both finish: each question with the correct answer and both picks.
function brainReview(state, ids) {
  return state.qs.map(function (s, i) {
    const q = byId[s.id];
    const correct = s.order.indexOf(q.answer);
    const picks = {};
    ids.forEach(function (id) { const a = state.answers[id]; picks[id] = a ? a.picks[i] : -1; });
    return { index: i, text: q.text, options: s.order.map(function (k) { return q.options[k]; }), correct: correct, picks: picks };
  });
}

module.exports = { CLOCK_MS, INVITE_MS, BRAIN_Q_MS, replay, turnOf, liveClocks, startChess, timeoutUpdate, applyMove, pickBrain, brainQuestions, recordAnswer, scoreBrain, brainReview };
