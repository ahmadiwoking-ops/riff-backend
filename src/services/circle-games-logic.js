// Friend Circle: group Brain Duel and the live chess knockout. Pure functions, no database.
// Chess and Brain Duel rules are shared with Deep Connections (deep-games-logic.js).
const G = require('./deep-games-logic');

const BRAIN_WINDOW_MS = 48 * 60 * 60 * 1000;  // results show when everyone finishes, or 48 hours after the start
const READY_MS = 3 * 60 * 1000;               // "Ready" lasts 3 minutes: both players tap it to start a live match
const WALKOVER_MS = 48 * 60 * 60 * 1000;      // an unplayed match is settled 48 hours after it opens

function shuffle(a, rnd) { a = a.slice(); for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); const t = a[i]; a[i] = a[j]; a[j] = t; } return a; }

// ---- Group Brain Duel
function startBrain(ids, rnd, now) {
  const st = G.pickBrain(rnd);
  st.players = ids.slice();
  st.deadline = now + BRAIN_WINDOW_MS;
  return st;
}
function brainAllDone(st) { return st.players.every(function (id) { return st.answers[id] && st.answers[id].doneAt; }); }
function brainOver(st, now) { return brainAllDone(st) || now > st.deadline; }
// Leaderboard: most right, then fastest. People who didn't finish go last.
function brainBoard(st) {
  return st.players.map(function (id) {
    const sc = G.scoreBrain(st, id);
    return { userId: id, right: sc ? sc.right : 0, total: st.qs.length, totalMs: sc ? sc.totalMs : 0, estimate: sc && sc.done ? sc.estimate : null, finished: !!(sc && sc.done), answered: st.answers[id] ? st.answers[id].picks.length : 0 };
  }).sort(function (a, b) {
    if (a.finished !== b.finished) return a.finished ? -1 : 1;
    if (b.right !== a.right) return b.right - a.right;
    return a.totalMs - b.totalMs;
  });
}

// ---- Chess knockout (2-4 players): semi-finals then a final. With 3 players one gets a bye to the final.
function startKnockout(ids, rnd, now) {
  const p = shuffle(ids, rnd);
  const m = function (id, a, b, from) { return { id: id, a: a || null, b: b || null, from: from || null, status: 'waiting', ready: {}, lastReadyBy: null, openedAt: a && b ? now : null, result: null, winnerId: null }; };
  let matches;
  if (p.length === 4) matches = [m('s1', p[0], p[1]), m('s2', p[2], p[3]), m('f', null, null, ['s1', 's2'])];
  else if (p.length === 3) matches = [m('s1', p[0], p[1]), m('f', null, p[2], ['s1', null])];
  else matches = [m('f', p[0], p[1])];
  return { players: p, matches: matches, championId: null };
}
function findMatch(st, mid) { return st.matches.find(function (x) { return x.id === mid; }); }
function asGame(m) { return { kind: 'chess', status: m.status === 'active' ? 'active' : 'finished', fen: m.fen, moves: m.moves, whiteId: m.whiteId, blackId: m.blackId, whiteMs: m.whiteMs, blackMs: m.blackMs, turnStartedAt: m.turnStartedAt }; }

// A knockout match needs a winner: a draw goes to whoever has more time left (equal time: black).
function settle(m, upd) {
  Object.assign(m, upd);
  if (upd.status === 'finished') {
    m.status = 'done';
    if (!m.winnerId) { m.winnerId = (m.whiteMs || 0) > (m.blackMs || 0) ? m.whiteId : m.blackId; m.result = (m.result || 'draw') + '_on_time_left'; }
  }
}
// Fill the final from the semi-final winners; settle a side nobody can fill; crown the champion. Returns events.
function advance(st, now, ev) {
  const gone = st.gone || [];
  st.matches.forEach(function (m) {
    if (!m.from || m.status !== 'waiting') return;
    m.from.forEach(function (src, i) {
      if (!src) return;
      const s = findMatch(st, src);
      if (s && s.status === 'done' && s.winnerId && gone.indexOf(s.winnerId) === -1) { if (i === 0 && !m.a) m.a = s.winnerId; if (i === 1 && !m.b) m.b = s.winnerId; }
    });
    const dead = function (i) {
      if (i === 0 ? m.a : m.b) return false;
      const src = m.from[i];
      if (!src) return true;
      const s = findMatch(st, src);
      return !!s && s.status === 'done' && (!s.winnerId || gone.indexOf(s.winnerId) !== -1);
    };
    if (dead(0) && dead(1)) { m.status = 'done'; m.result = 'no_players'; m.winnerId = null; ev.push({ e: 'done', match: m.id, winnerId: null, result: 'no_players' }); }
    else if (dead(0) && m.b) { m.status = 'done'; m.result = 'walkover'; m.winnerId = m.b; ev.push({ e: 'done', match: m.id, winnerId: m.b, result: 'walkover' }); }
    else if (dead(1) && m.a) { m.status = 'done'; m.result = 'walkover'; m.winnerId = m.a; ev.push({ e: 'done', match: m.id, winnerId: m.a, result: 'walkover' }); }
    else if (m.a && m.b && !m.openedAt) { m.openedAt = now; ev.push({ e: 'opened', match: m.id, a: m.a, b: m.b }); }
  });
  const f = findMatch(st, 'f');
  if (f && f.status === 'done' && st.championId === null && !st.finished) { st.finished = true; st.championId = f.winnerId || null; ev.push({ e: 'champion', userId: st.championId }); }
}
// Bring the knockout up to date: clocks that ran out, matches nobody played. Returns events.
function refreshKnockout(st, rnd, now) {
  const ev = [];
  st.matches.forEach(function (m) {
    if (m.status === 'active') {
      const t = G.timeoutUpdate(asGame(m), now);
      if (t) { settle(m, t); ev.push({ e: 'done', match: m.id, winnerId: m.winnerId, result: m.result }); }
    } else if (m.status === 'waiting' && m.a && m.b && m.openedAt && now - m.openedAt > WALKOVER_MS) {
      m.status = 'done'; m.result = 'walkover';
      m.winnerId = m.lastReadyBy || (rnd() < 0.5 ? m.a : m.b);
      ev.push({ e: 'done', match: m.id, winnerId: m.winnerId, result: 'walkover' });
    }
  });
  advance(st, now, ev);
  return ev;
}
function readyMatch(st, mid, uid, rnd, now) {
  const m = findMatch(st, mid);
  if (!m) return { error: 'Unknown match.' };
  if (m.a !== uid && m.b !== uid) return { error: 'You are not in this match.' };
  if (!m.a || !m.b) return { error: 'Waiting for the semi-final to finish.' };
  if (m.status !== 'waiting') return { ev: [] };
  Object.keys(m.ready).forEach(function (k) { if (now - m.ready[k] > READY_MS) delete m.ready[k]; });
  m.ready[uid] = now; m.lastReadyBy = uid;
  const other = m.a === uid ? m.b : m.a;
  if (m.ready[other]) {
    Object.assign(m, G.startChess({ createdBy: uid, playerIds: [m.a, m.b] }, rnd, now));
    m.status = 'active'; m.ready = {};
    return { ev: [{ e: 'started', match: m.id }] };
  }
  return { ev: [{ e: 'ready', match: m.id, userId: uid, other: other }] };
}
function moveMatch(st, mid, uid, mv, now) {
  const m = findMatch(st, mid);
  if (!m) return { error: 'Unknown match.' };
  const r = G.applyMove(asGame(m), uid, mv || {}, now);
  if (r.error) return { error: r.error };
  settle(m, r.update);
  const ev = [];
  if (m.status === 'done') { ev.push({ e: 'done', match: m.id, winnerId: m.winnerId, result: m.result }); advance(st, now, ev); }
  return { ev: ev, timedOut: !!r.timedOut };
}
function resignMatch(st, mid, uid, now) {
  const m = findMatch(st, mid);
  if (!m || (m.a !== uid && m.b !== uid)) return { error: 'You are not in this match.' };
  if (m.status !== 'active') return { error: 'This match is not being played.' };
  const cl = G.liveClocks(asGame(m), now);
  settle(m, { status: 'finished', result: 'resign', winnerId: uid === m.whiteId ? m.blackId : m.whiteId, whiteMs: cl.w, blackMs: cl.b, turnStartedAt: null });
  const ev = [{ e: 'done', match: m.id, winnerId: m.winnerId, result: 'resign' }];
  advance(st, now, ev);
  return { ev: ev };
}
// Someone left the circle: their matches go to the opponent; a final they would have reached is settled.
function removeFromKnockout(st, uid, now) {
  const ev = [];
  st.gone = (st.gone || []).concat([uid]);
  st.matches.forEach(function (m) {
    if (m.status === 'done' || (m.a !== uid && m.b !== uid)) return;
    const other = m.a === uid ? m.b : m.a;
    if (other) { m.status = 'done'; m.result = 'walkover'; m.winnerId = other; ev.push({ e: 'done', match: m.id, winnerId: other, result: 'walkover' }); }
    else if (m.a === uid) m.a = null; else m.b = null;
  });
  advance(st, now, ev);
  return ev;
}
function matchView(m, now) {
  const out = { id: m.id, a: m.a, b: m.b, status: m.status, result: m.result, winnerId: m.winnerId, ready: Object.keys(m.ready || {}).filter(function (k) { return now - m.ready[k] <= READY_MS; }) };
  if (m.status !== 'waiting') {
    out.whiteId = m.whiteId; out.blackId = m.blackId; out.fen = m.fen;
    out.moves = (m.moves || []).map(function (x) { return { san: x.san, from: x.from, to: x.to }; });
    out.turn = m.fen ? G.turnOf(m) : null;
    out.clocks = m.status === 'active' ? G.liveClocks(asGame(m), now) : { w: m.whiteMs, b: m.blackMs };
  }
  if (m.status === 'waiting' && m.openedAt) out.settlesAt = new Date(m.openedAt + WALKOVER_MS);
  return out;
}

module.exports = { BRAIN_WINDOW_MS, READY_MS, WALKOVER_MS, startBrain, brainAllDone, brainOver, brainBoard, startKnockout, refreshKnockout, readyMatch, moveMatch, resignMatch, removeFromKnockout, matchView, findMatch };
