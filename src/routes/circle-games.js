// Friend Circle games (2 to 4 players): Ludo, Snakes & Ladders with question squares,
// group Brain Duel and a live chess knockout. Prefix: /api/circle-games.
// Replaces the old question games (/api/games), which stay for older app versions.
//
// Everyone who is an active member when a game starts is in it. One game of each kind
// at a time per circle. Turn-based games: a player who has had the turn for 12 hours can
// be skipped by the others; a game nobody touches for 7 days ends. Someone who leaves the
// circle is taken out of its games.
const crypto = require('crypto');
const prisma = require('../db');
const { notify } = require('../services/push');
const BG = require('../services/board-games');
const CG = require('../services/circle-games-logic');
const G = require('../services/deep-games-logic');

const KINDS = ['ludo', 'snakes', 'brain', 'chess'];
const NAMES = { ludo: 'Ludo', snakes: 'Snakes & Ladders', brain: 'Brain Duel', chess: 'the chess knockout' };
const ICON = { ludo: '\uD83C\uDFB2', snakes: '\uD83D\uDC0D', brain: '\uD83E\uDDE0', chess: '\u265F\uFE0F' };
const SKIP_MS = 12 * 60 * 60 * 1000;
const IDLE_MS = 7 * 24 * 60 * 60 * 1000;
const CHESS_MAX_MS = 14 * 24 * 60 * 60 * 1000;
const MATCH_NAME = { s1: 'semi-final', s2: 'semi-final', f: 'final' };
const RESULT_TEXT = { checkmate: 'by checkmate', timeout: 'on time', resign: 'by resignation', walkover: 'by walkover' };

function rng() { return crypto.randomInt(0, 1000000000) / 1000000000; }
function clone(x) { return JSON.parse(JSON.stringify(x)); }

async function activeMembers(circleId) {
  const rows = await prisma.circleMember.findMany({ where: { circleId: circleId, isActive: true }, select: { userId: true, alias: true, user: { select: { alias: true } } } });
  return rows.map(function (r) { return { userId: r.userId, alias: (r.user && r.user.alias) || r.alias || 'Member' }; });
}
async function isMember(circleId, userId) {
  const m = await prisma.circleMember.findFirst({ where: { circleId: circleId, userId: userId, isActive: true }, select: { id: true } });
  return !!m;
}
// Version-checked save: if two changes arrive together only one wins.
async function save(g, data) {
  const r = await prisma.circlePlay.updateMany({ where: { id: g.id, version: g.version }, data: Object.assign({}, data, { version: g.version + 1 }) });
  if (r.count !== 1) return null;
  return prisma.circlePlay.findUnique({ where: { id: g.id } });
}
// Plain readable text, so older app versions show it as a message too.
async function card(circleId, senderId, text) {
  try { await prisma.message.create({ data: { circleId: circleId, senderId: senderId, type: 'game', content: text } }); } catch (e) { /* never break a game */ }
}
function push(to, title, body, circleId) {
  notify(to, 'game_started', title, body, { circleId: circleId, screen: 'circle', tab: 'games' }).catch(function () {});
}
function nameOf(st, id) { return (st.names && st.names[id]) || 'Someone'; }
function addLog(st, lines) { st.log = (st.log || []).concat(lines).slice(-8); }
function playerIds(g) { return (g.state && (g.state.order || g.state.players || [])).map(function (p) { return typeof p === 'string' ? p : p.id; }); }

// ---- Board games: events to log lines, chat cards and pushes
function boardText(st, ev) {
  const n = function (i) { return nameOf(st, st.players[i].id); };
  const lines = [];
  ev.forEach(function (e) {
    if (e.e === 'roll') lines.push(n(e.p) + ' rolled ' + e.v);
    else if (e.e === 'nomove') lines.push(n(e.p) + ' has no move');
    else if (e.e === 'out') lines.push(n(e.p) + ' brought a piece out');
    else if (e.e === 'capture') lines.push(n(e.p) + ' sent ' + n(e.victim) + '\u2019s piece home');
    else if (e.e === 'home') lines.push(n(e.p) + ' got a piece home');
    else if (e.e === 'ladder') lines.push(n(e.p) + ' climbed a ladder to ' + e.to);
    else if (e.e === 'snake') lines.push(n(e.p) + ' slid down a snake to ' + e.to);
    else if (e.e === 'bounce') lines.push(n(e.p) + ' needed exactly ' + e.need);
    else if (e.e === 'answered') lines.push(e.passed ? n(e.p) + ' passed the question (back 3)' : n(e.p) + ' answered a question');
    else if (e.e === 'skipped') lines.push(n(e.p) + '\u2019s turn was skipped');
    else if (e.e === 'left') lines.push(n(e.p) + ' left the circle');
    else if (e.e === 'turn' && e.again && !ev.some(function (x) { return x.e === 'win'; })) lines.push(n(e.p) + ' goes again');
  });
  return lines;
}
// Work out the chat cards and pushes for some board-game events. Updates st.notifiedAt, so
// call it before saving; send the outbox only once the save has gone through.
function planBoard(g, st, ev, circleId, actorId) {
  const out = { cards: [], pushes: [] };
  ev.forEach(function (e) { if (e.e === 'answered' && !e.passed) out.cards.push([st.players[e.p].id, '\u2753 ' + e.question + '\n' + e.text]); });
  const win = ev.find(function (e) { return e.e === 'win'; });
  if (win) {
    const w = st.players[win.p].id;
    out.cards.push([w, '\uD83C\uDFC6 ' + nameOf(st, w) + ' won ' + NAMES[g.kind] + (win.byDefault ? ' (everyone else left)' : '!')]);
    st.players.forEach(function (p) { if (p.id !== w && !p.out) out.pushes.push([p.id, nameOf(st, w) + ' won ' + NAMES[g.kind], 'Fancy a rematch?']); });
    return out;
  }
  // "Your turn" push, at most once every 2 minutes per player per game.
  const to = st.players[st.turn] && st.players[st.turn].id;
  if (!to || to === actorId) return out;
  st.notifiedAt = st.notifiedAt || {};
  if (Date.now() - (st.notifiedAt[to] || 0) < 2 * 60 * 1000) return out;
  st.notifiedAt[to] = Date.now();
  out.pushes.push([to, 'Your turn in ' + NAMES[g.kind], 'Your circle is waiting for you.']);
  return out;
}
async function send(circleId, out) {
  for (const c of out.cards) await card(circleId, c[0], c[1]);
  out.pushes.forEach(function (p) { push(p[0], p[1], p[2], circleId); });
}

// Bring a game up to date: leavers, idle games, Brain Duel deadline, chess clocks and walkovers.
async function refresh(g) {
  if (g.status !== 'active') return g;
  const now = Date.now();
  const members = await activeMembers(g.circleId);
  const ids = members.map(function (m) { return m.userId; });
  let st = clone(g.state);
  let data = null;
  const out = { cards: [], pushes: [] };
  if (g.kind === 'ludo' || g.kind === 'snakes') {
    let ev = [];
    st.players.forEach(function (p) {
      if (p.out || ids.indexOf(p.id) !== -1) return;
      const r = BG.remove(st, p.id);
      if (r) { st = Object.assign(r.state, { names: st.names, log: st.log, turnAt: now, notifiedAt: st.notifiedAt }); ev = ev.concat(r.events); }
    });
    if (ev.length) {
      addLog(st, boardText(st, ev));
      data = { state: st };
      const win = ev.find(function (e) { return e.e === 'win'; });
      if (win) { data.status = 'finished'; data.winnerId = st.players[win.p].id; }
      const o = planBoard(g, st, ev, g.circleId, null); out.cards = out.cards.concat(o.cards); out.pushes = out.pushes.concat(o.pushes);
    } else if (now - new Date(g.updatedAt).getTime() > IDLE_MS) data = { status: 'expired' };
  } else if (g.kind === 'brain') {
    const before = st.players.length;
    st.players = st.players.filter(function (id) { return ids.indexOf(id) !== -1 || (st.answers[id] && st.answers[id].doneAt); });
    if (CG.brainOver(st, now)) {
      const board = CG.brainBoard(st);
      data = { state: st, status: 'finished', winnerId: board[0] && board[0].finished ? board[0].userId : null };
      out.cards.push([g.createdBy, '\uD83E\uDDE0 Brain Duel results: ' + board.filter(function (b) { return b.finished; }).map(function (b, i) { return (i + 1) + '. ' + nameOf(st, b.userId) + ' ' + b.right + '/' + b.total; }).join(' \u00B7 ') + (board.some(function (b) { return !b.finished; }) ? ' (not everyone finished)' : '')]);
      st.players.forEach(function (id) { out.pushes.push([id, 'Brain Duel results are in', 'See where you finished in your circle.']); });
    } else if (st.players.length !== before) data = { state: st };
  } else if (g.kind === 'chess') {
    let ev = [], changed = false;
    st.players.forEach(function (id) { if (ids.indexOf(id) === -1 && (st.gone || []).indexOf(id) === -1) { changed = true; ev = ev.concat(CG.removeFromKnockout(st, id, now)); } });
    ev = ev.concat(CG.refreshKnockout(st, rng, now));
    if (ev.length || changed) { data = { state: st }; chessEvents(g, st, ev, out); }
    if (st.finished) { data = data || { state: st }; data.status = 'finished'; data.winnerId = st.championId; }
    else if (now - new Date(g.createdAt).getTime() > CHESS_MAX_MS) data = { status: 'expired' };
  }
  if (!data) return g;
  const n = await save(g, data);
  if (!n) return prisma.circlePlay.findUnique({ where: { id: g.id } });
  await send(g.circleId, out);
  return n;
}
function chessEvents(g, st, ev, out) {
  ev.forEach(function (e) {
    const m = CG.findMatch(st, e.match);
    if (e.e === 'done' && e.winnerId && m) {
      const loser = m.a === e.winnerId ? m.b : m.a;
      const how = RESULT_TEXT[String(e.result || '').replace('_on_time_left', '')] || '';
      const extra = /_on_time_left$/.test(e.result || '') ? ' (a draw, decided on time left)' : '';
      out.cards.push([e.winnerId, '\u265F\uFE0F ' + nameOf(st, e.winnerId) + ' beat ' + (loser ? nameOf(st, loser) : 'their opponent') + ' in the ' + MATCH_NAME[m.id] + (how ? ' ' + how : '') + extra]);
    } else if (e.e === 'opened') {
      out.cards.push([e.a, '\u265F\uFE0F Chess final: ' + nameOf(st, e.a) + ' v ' + nameOf(st, e.b) + '. Tap Ready when you\u2019re both free.']);
      out.pushes.push([e.a, 'You\u2019re in the chess final', 'Against ' + nameOf(st, e.b) + '. Tap Ready when you\u2019re free.']);
      out.pushes.push([e.b, 'You\u2019re in the chess final', 'Against ' + nameOf(st, e.a) + '. Tap Ready when you\u2019re free.']);
    } else if (e.e === 'champion' && e.userId) {
      out.cards.push([e.userId, '\uD83C\uDFC6 ' + nameOf(st, e.userId) + ' won the chess knockout!']);
      st.players.forEach(function (id) { if (id !== e.userId) out.pushes.push([id, nameOf(st, e.userId) + ' won the chess knockout', 'Fancy another tournament?']); });
    }
  });
}

function view(g, me) {
  const st = g.state;
  const base = { id: g.id, kind: g.kind, status: g.status, version: g.version, circleId: g.circleId, createdBy: g.createdBy, winnerId: g.winnerId, me: me, serverNow: Date.now() };
  const now = Date.now();
  if (g.kind === 'ludo' || g.kind === 'snakes') {
    const myIndex = st.players.findIndex(function (p) { return p.id === me; });
    const myTurn = g.status === 'active' && myIndex === st.turn;
    const turnSince = st.turnAt || new Date(g.updatedAt).getTime();
    return Object.assign(base, {
      players: st.players.map(function (p, i) { return { userId: p.id, alias: nameOf(st, p.id), out: !!p.out, seat: p.seat, pos: p.pos, tokens: p.tokens, home: p.tokens ? BG.homeCount(p) : undefined }; }),
      myIndex: myIndex, turn: st.turn, myTurn: myTurn, phase: st.phase, dice: st.dice,
      movable: myTurn && st.phase === 'move' ? st.movable : [],
      question: st.question ? { text: st.question.text, forMe: myTurn, who: nameOf(st, st.players[st.question.p].id) } : null,
      log: st.log || [], tokensEach: st.rules.pieces, board: g.kind === 'snakes' ? BG.SL : null,
      canSkip: g.status === 'active' && myIndex !== -1 && !myTurn && now - turnSince > SKIP_MS,
      turnSince: new Date(turnSince),
    });
  }
  if (g.kind === 'brain') {
    const mine = st.answers[me] || { picks: [] };
    const out = Object.assign(base, {
      questions: G.brainQuestions(st), secondsPerQuestion: G.BRAIN_Q_MS / 1000, myAnswered: mine.picks.length,
      iFinished: !!mine.doneAt, inGame: st.players.indexOf(me) !== -1, deadline: new Date(st.deadline),
      progress: st.players.map(function (id) { const a = st.answers[id]; return { userId: id, alias: nameOf(st, id), answered: a ? a.picks.length : 0, finished: !!(a && a.doneAt) }; }),
    });
    if (g.status === 'finished') {
      out.leaderboard = CG.brainBoard(st).map(function (b) { return Object.assign(b, { alias: nameOf(st, b.userId), isYou: b.userId === me }); });
      if (mine.doneAt) out.review = G.brainReview(st, [me]).map(function (r) { return { index: r.index, text: r.text, options: r.options, correct: r.correct, myPick: r.picks[me] }; });
      out.disclaimer = 'Just for fun. The IQ-style estimate is not a real IQ test.';
    }
    return out;
  }
  // chess knockout
  const myMatch = st.matches.find(function (m) { return m.status !== 'done' && (m.a === me || m.b === me); });
  return Object.assign(base, {
    names: st.names, players: st.players, championId: st.championId || null,
    matches: st.matches.map(function (m) { return CG.matchView(m, now); }),
    myMatch: myMatch ? myMatch.id : null, readyMs: CG.READY_MS,
  });
}

async function load(request, reply) {
  const me = request.user.id;
  const g0 = await prisma.circlePlay.findUnique({ where: { id: request.params.id } });
  if (!g0 || !(await isMember(g0.circleId, me))) { reply.code(404).send({ error: 'Game not found.' }); return null; }
  const g = await refresh(g0);
  return { g: g, me: me };
}
function conflict(reply, g, me) { return reply.code(409).send({ error: 'Something changed. Try again.', game: view(g, me) }); }

// One line per finished game for the Past games list.
function pastSummary(g, me) {
  const st = g.state || {};
  let line;
  if (g.status === 'expired') line = 'Ended after a week without moves';
  else if (g.status === 'ended') line = 'Ended early';
  else if (g.kind === 'brain') {
    const b = CG.brainBoard(st).filter(function (x) { return x.finished; });
    line = b.length ? b.slice(0, 4).map(function (x, i) { return (i + 1) + '. ' + (x.userId === me ? 'You' : nameOf(st, x.userId)) + ' ' + x.right + '/' + x.total; }).join(' \u00B7 ') : 'Nobody finished';
  } else if (g.winnerId) line = (g.winnerId === me ? 'You' : nameOf(st, g.winnerId)) + ' won';
  else line = 'Finished';
  return { id: g.id, kind: g.kind, status: g.status, finishedAt: g.updatedAt, line: line, iWon: !!g.winnerId && g.winnerId === me };
}

async function circleGameRoutes(app) {
  // The Games tab: each game's current state for this circle.
  app.get('/circle/:circleId', { preHandler: [app.authenticate] }, async (request, reply) => {
    const me = request.user.id;
    const circleId = request.params.circleId;
    if (!(await isMember(circleId, me))) return reply.code(403).send({ error: 'You are not a member of this circle.' });
    const members = await activeMembers(circleId);
    const recent = await prisma.circlePlay.findMany({ where: { circleId: circleId, OR: [{ status: 'active' }, { updatedAt: { gt: new Date(Date.now() - 3 * 24 * 60 * 60 * 1000) } }] }, orderBy: { createdAt: 'desc' }, take: 12 });
    const games = {};
    for (const g0 of recent) {
      if (games[g0.kind] && games[g0.kind].status === 'active') continue;
      const g = g0.status === 'active' ? await refresh(g0) : g0;
      if (games[g.kind] && g.status !== 'active') continue;
      const v = view(g, me);
      let needsMe = false;
      if (g.status === 'active') {
        if (g.kind === 'ludo' || g.kind === 'snakes') needsMe = v.myTurn;
        else if (g.kind === 'brain') needsMe = v.inGame && !v.iFinished;
        else if (g.kind === 'chess') needsMe = !!v.myMatch && v.matches.some(function (m) { return m.id === v.myMatch && (m.status === 'active' || (m.a && m.b)); });
      }
      games[g.kind] = { id: g.id, kind: g.kind, status: g.status, needsMe: needsMe, winnerId: g.winnerId, winnerAlias: g.winnerId ? nameOf(g.state, g.winnerId) : null, players: playerIds(g).length };
    }
    // Past games, newest first, so results stay visible after a new game starts.
    const past = await prisma.circlePlay.findMany({ where: { circleId: circleId, status: { in: ['finished', 'ended', 'expired'] } }, orderBy: { updatedAt: 'desc' }, take: 30 });
    const history = past.map(function (g) { return pastSummary(g, me); });
    return { games: games, memberCount: members.length, me: me, history: history };
  });

  // Start a game with everyone currently in the circle (or open the one already running).
  app.post('/start', { preHandler: [app.authenticate] }, async (request, reply) => {
    const me = request.user.id;
    const b = request.body || {};
    if (KINDS.indexOf(b.kind) === -1) return reply.code(400).send({ error: 'Unknown game.' });
    const circleId = String(b.circleId || '');
    if (!(await isMember(circleId, me))) return reply.code(403).send({ error: 'You are not a member of this circle.' });
    const running = await prisma.circlePlay.findFirst({ where: { circleId: circleId, kind: b.kind, status: 'active' }, orderBy: { createdAt: 'desc' } });
    if (running) { const g = await refresh(running); if (g.status === 'active') return { game: view(g, me), existing: true }; }
    const members = await activeMembers(circleId);
    if (members.length < 2) return reply.code(400).send({ error: 'You need at least 2 people in the circle to play.' });
    const list = members.slice(0, 4);
    // The starter goes first in board games.
    list.sort(function (x, y) { return (x.userId === me ? 0 : 1) - (y.userId === me ? 0 : 1); });
    const ids = list.map(function (m) { return m.userId; });
    const names = {}; list.forEach(function (m) { names[m.userId] = m.alias; });
    const now = Date.now();
    let state;
    if (b.kind === 'ludo') state = BG.create('ludo', ids, { pieces: 2, questions: false });
    else if (b.kind === 'snakes') state = BG.create('snakes', ids, { questions: true });
    else if (b.kind === 'brain') state = CG.startBrain(ids, rng, now);
    else state = CG.startKnockout(ids, rng, now);
    state.names = names; state.turnAt = now; state.log = [];
    const g = await prisma.circlePlay.create({ data: { circleId: circleId, kind: b.kind, status: 'active', createdBy: me, state: state } });
    const who = names[me];
    const roster = list.map(function (m) { return m.alias; }).join(', ');
    let text;
    if (b.kind === 'brain') text = ICON.brain + ' ' + who + ' started a Brain Duel for ' + roster + ': 15 puzzles each. Results when everyone finishes (or in 48 hours).';
    else if (b.kind === 'chess') {
      const ms = state.matches.filter(function (m) { return m.a && m.b; }).map(function (m) { return names[m.a] + ' v ' + names[m.b]; });
      const bye = state.matches.find(function (m) { return m.id === 'f' && m.from && m.b && !m.a; });
      text = ICON.chess + ' ' + who + ' started a chess knockout! ' + (state.matches.length > 1 ? 'Semi-finals: ' : 'Final: ') + ms.join(' and ') + (bye ? '. ' + names[bye.b] + ' goes straight to the final.' : '.') + ' Live games, 10 minutes each: tap Ready when you\u2019re free.';
    } else text = ICON[b.kind] + ' ' + who + ' started ' + NAMES[b.kind] + ' with ' + roster + '. Take your turns whenever you like.' + (b.kind === 'snakes' ? ' Question squares ask you something about yourself.' : '');
    await card(circleId, me, text);
    ids.forEach(function (id) { if (id !== me) push(id, who + ' started ' + NAMES[b.kind], 'Open your circle to play.', circleId); });
    return { game: view(g, me) };
  });

  // Game state. ?v=<version>: { unchanged: true } when nothing changed (cheap polling).
  app.get('/:id', { preHandler: [app.authenticate] }, async (request, reply) => {
    const r = await load(request, reply); if (!r) return;
    const v = request.query && request.query.v;
    if (v !== undefined && String(r.g.version) === String(v)) return { unchanged: true, version: r.g.version, serverNow: Date.now() };
    return { game: view(r.g, r.me) };
  });

  // Ludo / Snakes & Ladders: { t: 'roll' } | { t: 'move', token } | { t: 'answer', text, passed }
  app.post('/:id/act', { preHandler: [app.authenticate] }, async (request, reply) => {
    const r = await load(request, reply); if (!r) return;
    const g = r.g, me = r.me;
    if (g.kind !== 'ludo' && g.kind !== 'snakes') return reply.code(400).send({ error: 'Wrong game.' });
    if (g.status !== 'active') return { game: view(g, me) };
    const b = request.body || {};
    const res = BG.act(g.state, me, { t: b.t, token: b.token, text: b.text, passed: b.passed }, rng);
    if (res.error) return reply.code(400).send({ error: res.error, game: view(g, me) });
    const st = Object.assign(res.state, { names: g.state.names, notifiedAt: g.state.notifiedAt, log: g.state.log, turnAt: res.state.turn !== g.state.turn ? Date.now() : (g.state.turnAt || Date.now()) });
    addLog(st, boardText(st, res.events));
    const win = res.events.find(function (e) { return e.e === 'win'; });
    const data = win ? { state: st, status: 'finished', winnerId: st.players[win.p].id } : { state: st };
    const out = planBoard(g, st, res.events, g.circleId, me);
    const n = await save(g, data);
    if (!n) return conflict(reply, await prisma.circlePlay.findUnique({ where: { id: g.id } }), me);
    await send(g.circleId, out);
    return { game: view(n, me) };
  });

  // Skip someone who has had the turn for 12 hours or more.
  app.post('/:id/skip', { preHandler: [app.authenticate] }, async (request, reply) => {
    const r = await load(request, reply); if (!r) return;
    const g = r.g, me = r.me;
    const v = g.kind === 'ludo' || g.kind === 'snakes' ? view(g, me) : null;
    if (!v || !v.canSkip) return reply.code(400).send({ error: 'You can skip a turn once it has waited 12 hours.' });
    const res = BG.skip(g.state);
    if (res.error) return reply.code(400).send({ error: res.error });
    const st = Object.assign(res.state, { names: g.state.names, notifiedAt: g.state.notifiedAt, log: g.state.log, turnAt: Date.now() });
    addLog(st, boardText(st, res.events));
    const out = planBoard(g, st, res.events, g.circleId, me);
    const n = await save(g, { state: st });
    if (!n) return conflict(reply, await prisma.circlePlay.findUnique({ where: { id: g.id } }), me);
    await send(g.circleId, out);
    return { game: view(n, me) };
  });

  // Brain Duel: answer one question (in order). Body: { index, pick, ms } (pick -1 = ran out of time).
  app.post('/:id/answer', { preHandler: [app.authenticate] }, async (request, reply) => {
    const r = await load(request, reply); if (!r) return;
    const g = r.g, me = r.me;
    if (g.kind !== 'brain') return reply.code(400).send({ error: 'Wrong game.' });
    if (g.status !== 'active') return { game: view(g, me) };
    if (g.state.players.indexOf(me) === -1) return reply.code(400).send({ error: 'This Brain Duel started before you joined. Start a new one to play.' });
    const b = request.body || {};
    const st = clone(g.state);
    const res = G.recordAnswer(st, me, b.index, b.pick, b.ms);
    if (res.error) return reply.code(400).send({ error: res.error });
    if (res.ignored) return { game: view(g, me) };
    const n = await save(g, { state: st });
    if (!n) return conflict(reply, await prisma.circlePlay.findUnique({ where: { id: g.id } }), me);
    const fin = await refresh(n);   // finishes the duel if this was the last player
    if (res.done && fin.status === 'active') {
      st.players.forEach(function (id) { if (id !== me && !(st.answers[id] && st.answers[id].doneAt)) push(id, nameOf(st, me) + ' finished the Brain Duel', 'Play your 15 puzzles to see the leaderboard.', g.circleId); });
    }
    return { game: view(fin, me) };
  });

  // Chess knockout: tap Ready for your match (both within 3 minutes starts it).
  app.post('/:id/ready', { preHandler: [app.authenticate] }, async (request, reply) => {
    const r = await load(request, reply); if (!r) return;
    const g = r.g, me = r.me;
    if (g.kind !== 'chess' || g.status !== 'active') return reply.code(400).send({ error: 'This knockout is not running.', game: view(g, me) });
    const st = clone(g.state);
    const res = CG.readyMatch(st, String((request.body || {}).match || ''), me, rng, Date.now());
    if (res.error) return reply.code(400).send({ error: res.error, game: view(g, me) });
    const n = await save(g, { state: st });
    if (!n) return conflict(reply, await prisma.circlePlay.findUnique({ where: { id: g.id } }), me);
    const e = res.ev[0];
    if (e && e.e === 'ready') push(e.other, nameOf(st, me) + ' is ready for your chess ' + MATCH_NAME[e.match], 'Open your circle within 3 minutes to start.', g.circleId);
    return { game: view(n, me) };
  });
  app.post('/:id/move', { preHandler: [app.authenticate] }, async (request, reply) => {
    const r = await load(request, reply); if (!r) return;
    const g = r.g, me = r.me;
    if (g.kind !== 'chess') return reply.code(400).send({ error: 'Wrong game.' });
    const b = request.body || {};
    const st = clone(g.state);
    const res = CG.moveMatch(st, String(b.match || ''), me, { from: b.from, to: b.to, promotion: b.promotion }, Date.now());
    if (res.error) return reply.code(400).send({ error: res.error, game: view(g, me) });
    const out = { cards: [], pushes: [] }; chessEvents(g, st, res.ev, out);
    const data = { state: st };
    if (st.finished) { data.status = 'finished'; data.winnerId = st.championId; }
    const n = await save(g, data);
    if (!n) return conflict(reply, await prisma.circlePlay.findUnique({ where: { id: g.id } }), me);
    await send(g.circleId, out);
    return { game: view(n, me), timedOut: res.timedOut };
  });
  app.post('/:id/resign', { preHandler: [app.authenticate] }, async (request, reply) => {
    const r = await load(request, reply); if (!r) return;
    const g = r.g, me = r.me;
    if (g.kind !== 'chess') return reply.code(400).send({ error: 'Wrong game.' });
    const st = clone(g.state);
    const res = CG.resignMatch(st, String((request.body || {}).match || ''), me, Date.now());
    if (res.error) return reply.code(400).send({ error: res.error, game: view(g, me) });
    const out = { cards: [], pushes: [] }; chessEvents(g, st, res.ev, out);
    const data = { state: st };
    if (st.finished) { data.status = 'finished'; data.winnerId = st.championId; }
    const n = await save(g, data);
    if (!n) return conflict(reply, await prisma.circlePlay.findUnique({ where: { id: g.id } }), me);
    await send(g.circleId, out);
    return { game: view(n, me) };
  });

  // Any player can end a game for everyone.
  app.post('/:id/end', { preHandler: [app.authenticate] }, async (request, reply) => {
    const r = await load(request, reply); if (!r) return;
    const g = r.g, me = r.me;
    if (g.status !== 'active') return { game: view(g, me) };
    if (playerIds(g).indexOf(me) === -1) return reply.code(403).send({ error: 'Only players can end this game.' });
    const n = await save(g, { status: 'ended' });
    if (!n) return conflict(reply, await prisma.circlePlay.findUnique({ where: { id: g.id } }), me);
    await card(g.circleId, me, ICON[g.kind] + ' ' + nameOf(g.state, me) + ' ended ' + NAMES[g.kind] + '.');
    return { game: view(n, me) };
  });
}

module.exports = circleGameRoutes;
