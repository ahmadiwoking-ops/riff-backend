// Board games for Friend Circles: Ludo and Snakes & Ladders, 2 to 4 players, turn-based.
// Pure logic, no database. The server is the referee: it rolls the dice and checks every move.
//
//   var s = BG.create('snakes' | 'ludo', [userId, ...], { pieces: 2, questions: true });
//   var r = BG.act(s, userId, { t: 'roll' } | { t: 'move', token } | { t: 'answer', text, passed }, rng);
//   r.error -> refuse; r.state -> save; r.events -> what happened (for the log, chat and pushes)
//
// A player who leaves the circle is marked out: their turns are skipped and their pieces stay put.

// Riff questions: light, safe for people who may not have revealed yet (no names, workplaces, addresses or photos).
var QUESTIONS = [
  "What's a small thing that made your week better?",
  "What's a skill you'd love to learn next?",
  "Describe your perfect Sunday in three words.",
  "What's the best advice anyone has given you?",
  "Which song always lifts your mood?",
  "What's something you've changed your mind about?",
  "Tea or coffee, and how do you take it?",
  "What could you talk about for an hour without notes?",
  "What did you want to be when you were ten?",
  "What's the last thing that made you laugh out loud?",
  "Night owl or early bird? Make your case.",
  "Which film would you happily watch again tonight?",
  "If a flight was free, where would you go tomorrow?",
  "What do people often get wrong about you?",
  "What's your go-to comfort food?",
  "What's a small habit you're proud of?",
  "Beach, city or mountains? Why?",
  "What's one thing you want to do before next summer?",
  "What makes someone a friend you'd call at 2am?",
  "What's a compliment you still remember?",
  "What's a hobby you'd pick up if you had more time?",
  "What's the best meal you've had this year?",
  "Which three things would make a perfect evening with this group?",
  "What's something you're looking forward to?",
];

var SL = {
  ladders: { 4: 25, 13: 46, 33: 49, 42: 63, 50: 69, 62: 81, 74: 92 },
  snakes: { 27: 5, 40: 3, 43: 18, 54: 31, 66: 45, 76: 58, 89: 53, 99: 41 },
  riff: [8, 21, 36, 47, 57, 71, 84, 95],
};

// Ludo: 52 shared track squares, then 5 home-column squares (51-55), home is 56.
// A piece's progress p: -1 in base, 0-50 on the track, 51-55 home column, 56 home.
var LUDO = { safe: [0, 8, 13, 21, 26, 34, 39, 47] };
var SEATS = { 2: [0, 2], 3: [0, 1, 2], 4: [0, 1, 2, 3] };

function clone(s) { return JSON.parse(JSON.stringify(s)); }
function d6(rng) { return 1 + Math.floor(rng() * 6); }
function abs(seat, p) { return (seat * 13 + p) % 52; }

function pickQ(s, rng) {
  if (s.used.length >= QUESTIONS.length) s.used = [];
  var i; do { i = Math.floor(rng() * QUESTIONS.length); } while (s.used.indexOf(i) !== -1);
  s.used.push(i);
  return QUESTIONS[i];
}

function create(type, ids, opts) {
  opts = opts || {};
  if (ids.length < 2 || ids.length > 4) throw new Error('Needs 2 to 4 players');
  var s = { type: type, turn: 0, phase: 'roll', dice: null, question: null, winner: null, movable: [], used: [],
    rules: { pieces: opts.pieces === 4 ? 4 : 2, questions: opts.questions !== false }, players: [] };
  if (type === 'snakes') s.players = ids.map(function (id) { return { id: id, pos: 0, out: false }; });
  else if (type === 'ludo') {
    var seats = SEATS[ids.length];
    s.players = ids.map(function (id, i) { return { id: id, seat: seats[i], tokens: new Array(s.rules.pieces).fill(-1), out: false }; });
  } else throw new Error('Unknown game type');
  return s;
}

function done(s, ev) { return { state: s, events: ev }; }
function inCount(s) { return s.players.filter(function (p) { return !p.out; }).length; }

// Move to the next player who is still in (or keep the turn for an extra roll).
function next(s, ev, extra) {
  s.question = null; s.movable = []; s.phase = 'roll';
  var t = s.turn, before = s.turn;
  if (!extra || s.players[t].out) {
    for (var k = 1; k <= s.players.length; k++) { var c = (t + k) % s.players.length; if (!s.players[c].out) { t = c; break; } }
  }
  s.turn = t;
  ev.push({ e: 'turn', p: s.turn, again: s.turn === before });
  return done(s, ev);
}

function ask(s, ev, rng, extra, token) {
  s.phase = 'question';
  s.question = { p: s.turn, text: pickQ(s, rng), extra: !!extra, token: token === undefined ? null : token };
  ev.push({ e: 'question', p: s.turn, text: s.question.text });
  return done(s, ev);
}

// ---- Snakes & Ladders
function slJumps(s, me, ev) {
  for (var g = 0; g < 4; g++) {
    var f = me.pos;
    if (SL.ladders[f]) { me.pos = SL.ladders[f]; ev.push({ e: 'ladder', p: s.turn, from: f, to: me.pos }); }
    else if (SL.snakes[f]) { me.pos = SL.snakes[f]; ev.push({ e: 'snake', p: s.turn, from: f, to: me.pos }); }
    else return;
  }
}
function slRoll(s, me, rng, ev) {
  var v = d6(rng), t = me.pos + v;
  s.dice = v; ev.push({ e: 'roll', p: s.turn, v: v });
  if (t > 100) { ev.push({ e: 'bounce', p: s.turn, need: 100 - me.pos }); t = 200 - t; }   // exact roll to finish
  me.pos = t; slJumps(s, me, ev);
  if (me.pos === 100) { s.phase = 'over'; s.winner = s.turn; ev.push({ e: 'win', p: s.turn }); return done(s, ev); }
  var extra = v === 6;
  if (s.rules.questions && SL.riff.indexOf(me.pos) !== -1) return ask(s, ev, rng, extra);
  return next(s, ev, extra);
}

// ---- Ludo
function movable(me, v) {
  var m = [];
  me.tokens.forEach(function (p, i) { if (p === -1 ? v === 6 : p !== 56 && p + v <= 56) m.push(i); });
  return m;
}
function ludoRoll(s, me, rng, ev) {
  var v = d6(rng); s.dice = v; ev.push({ e: 'roll', p: s.turn, v: v });
  var m = movable(me, v);
  if (!m.length) { ev.push({ e: 'nomove', p: s.turn }); return next(s, ev, false); }
  s.phase = 'move'; s.movable = m;
  return done(s, ev);
}
function ludoMove(s, me, tk, rng, ev) {
  tk = Number(tk);
  if (s.movable.indexOf(tk) === -1) return { error: 'That piece cannot move.' };
  var v = s.dice, from = me.tokens[tk], to = from === -1 ? 0 : from + v, capture = false;
  me.tokens[tk] = to; s.movable = [];
  ev.push({ e: from === -1 ? 'out' : 'moved', p: s.turn, token: tk, v: v });
  if (to <= 50) {
    var a = abs(me.seat, to);
    if (LUDO.safe.indexOf(a) === -1) s.players.forEach(function (o, oi) {
      if (o === me) return;
      o.tokens.forEach(function (op, ti) {
        if (op >= 0 && op <= 50 && abs(o.seat, op) === a) { o.tokens[ti] = -1; capture = true; ev.push({ e: 'capture', p: s.turn, victim: oi, token: ti }); }
      });
    });
  }
  if (to === 56) ev.push({ e: 'home', p: s.turn, token: tk });
  if (me.tokens.every(function (p) { return p === 56; })) { s.phase = 'over'; s.winner = s.turn; ev.push({ e: 'win', p: s.turn }); return done(s, ev); }
  return next(s, ev, v === 6 || capture || to === 56);
}

// ---- Answering a question square. Passing costs 3 squares.
function answer(s, me, a, ev) {
  var q = s.question, text = String(a.text || '').trim().slice(0, 280), passed = !!a.passed;
  if (!passed && !text) return { error: 'Write an answer, or pass.' };
  ev.push({ e: 'answered', p: s.turn, question: q.text, text: passed ? '' : text, passed: passed });
  if (passed) { me.pos = Math.max(1, me.pos - 3); slJumps(s, me, ev); }
  return next(s, ev, q.extra);
}

function act(state, playerId, a, rng) {
  rng = rng || Math.random;
  if (!state || !a) return { error: 'Bad request.' };
  var s = clone(state), ev = [], me = s.players[s.turn];
  if (s.phase === 'over') return { error: 'This game has finished.' };
  if (!me || me.id !== playerId) return { error: "It's not your turn." };
  if (a.t === 'answer') return s.phase === 'question' ? answer(s, me, a, ev) : { error: 'There is no question to answer.' };
  if (s.type === 'snakes') return a.t === 'roll' && s.phase === 'roll' ? slRoll(s, me, rng, ev) : { error: s.phase === 'question' ? 'Answer the question first.' : 'Roll the dice.' };
  if (a.t === 'roll' && s.phase === 'roll') return ludoRoll(s, me, rng, ev);
  if (a.t === 'move' && s.phase === 'move') return ludoMove(s, me, a.token, rng, ev);
  return { error: s.phase === 'move' ? 'Pick a piece to move.' : 'Roll the dice.' };
}

// Skip the current player's turn (they've gone quiet). A pending question counts as passed without the penalty.
function skip(state) {
  var s = clone(state), ev = [];
  if (s.phase === 'over') return { error: 'This game has finished.' };
  ev.push({ e: 'skipped', p: s.turn });
  return next(s, ev, false);
}

// Someone left the circle: take them out of the game. Ends the game if fewer than 2 are left.
function remove(state, userId) {
  var s = clone(state), ev = [];
  var i = s.players.findIndex(function (p) { return p.id === userId; });
  if (i === -1 || s.players[i].out || s.phase === 'over') return null;
  s.players[i].out = true;
  ev.push({ e: 'left', p: i });
  if (inCount(s) < 2) {
    var last = s.players.findIndex(function (p) { return !p.out; });
    s.phase = 'over'; s.winner = last; ev.push({ e: 'win', p: last, byDefault: true });
    return done(s, ev);
  }
  if (s.turn === i) return next(s, ev, false);
  return done(s, ev);
}

function homeCount(p) { return (p.tokens || []).filter(function (t) { return t === 56; }).length; }

module.exports = { QUESTIONS: QUESTIONS, SL: SL, LUDO: LUDO, SEATS: SEATS, create: create, act: act, skip: skip, remove: remove, abs: abs, movable: movable, homeCount: homeCount };
