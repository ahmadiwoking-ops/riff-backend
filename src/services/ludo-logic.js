// Quick Ludo for two (2 tokens each), turn-based. Pure functions: no database access.
// Positions per token: -1 base, 0..50 main track (relative to the player's start),
// 51..55 home column, 56 home. Seat 0 starts on track square 0, seat 1 on square 26.
const TOKENS = 2;
const FINISH = 56;
const STARTS = [0, 26];
const SAFE = [0, 8, 13, 21, 26, 34, 39, 47];
const IDLE_MS = 7 * 24 * 60 * 60 * 1000;   // a game nobody touches for 7 days ends

function startLudo(order) {
  const tokens = {};
  order.forEach(function (id) { tokens[id] = new Array(TOKENS).fill(-1); });
  return { order: order.slice(), tokens: tokens, turn: order[0], die: null, rolled: false, events: [], notifiedAt: {} };
}
function seat(st, uid) { return st.order.indexOf(uid); }
function other(st, uid) { return st.order[0] === uid ? st.order[1] : st.order[0]; }
function absPos(st, uid, p) { return (STARTS[seat(st, uid)] + p) % 52; }
function movable(st, uid, d) {
  return st.tokens[uid].map(function (_, i) { return i; }).filter(function (i) {
    const p = st.tokens[uid][i];
    if (p === FINISH) return false;
    if (p < 0) return d === 6;
    return p + d <= FINISH;
  });
}
function event(st, text) { st.events = (st.events || []).concat([text]).slice(-6); }
function homeCount(st, uid) { return st.tokens[uid].filter(function (q) { return q === FINISH; }).length; }

function roll(st, uid, rnd, names) {
  if (st.turn !== uid) return { error: 'It is not your turn.' };
  if (st.rolled) return { error: 'Move a token first.' };
  const d = 1 + Math.floor(rnd() * 6);
  st.die = d;
  const mv = movable(st, uid, d);
  if (!mv.length) {
    event(st, names[uid] + ' rolled ' + d + ' (no move)');
    st.rolled = false;
    st.turn = other(st, uid);
    return { state: st, passed: true };
  }
  st.rolled = true;
  event(st, names[uid] + ' rolled ' + d);
  return { state: st, movable: mv };
}

function move(st, uid, token, names) {
  if (st.turn !== uid) return { error: 'It is not your turn.' };
  if (!st.rolled) return { error: 'Roll the dice first.' };
  const i = Number(token);
  if (movable(st, uid, st.die).indexOf(i) === -1) return { error: 'That token cannot move.' };
  const d = st.die;
  const p = st.tokens[uid][i];
  const np = p < 0 ? 0 : p + d;
  st.tokens[uid][i] = np;
  let extra = d === 6;
  let text = names[uid] + (p < 0 ? ' brought a token out' : ' moved ' + d);
  if (np <= 50) {
    const a = absPos(st, uid, np);
    if (SAFE.indexOf(a) === -1) {
      const o = other(st, uid);
      st.tokens[o].forEach(function (q, j) {
        if (q >= 0 && q <= 50 && absPos(st, o, q) === a) { st.tokens[o][j] = -1; extra = true; text = names[uid] + ' sent ' + names[o] + "'s token home"; }
      });
    }
  }
  if (np === FINISH) { extra = true; text = names[uid] + ' got a token home'; }
  event(st, text);
  st.rolled = false;
  if (homeCount(st, uid) === TOKENS) return { state: st, winnerId: uid };
  if (!extra) st.turn = other(st, uid);
  else event(st, names[uid] + ' rolls again');
  return { state: st, extra: extra };
}

module.exports = { TOKENS, FINISH, STARTS, SAFE, IDLE_MS, startLudo, roll, move, movable, homeCount, absPos, other };
