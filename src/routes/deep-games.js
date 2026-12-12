// Deep Connection games: live chess, Brain Duel (IQ-style, just for fun) and quick Ludo.
// Prefix: /api/deep-games. Rules live in services/deep-games-logic.js.
//
// Chess is live: both players poll GET /:id?v=<version> about once a second while
// the board is open; each player has a 10-minute clock, so an abandoned game ends
// on time. Invites expire after 3 minutes.
// Brain Duel: same 15 puzzles for both, played whenever; results unlock when both finish.
// Ludo: 2 tokens each, turn-based; the server rolls the dice. Idle for 7 days = ends.
const prisma = require('../db');
const { notify } = require('../services/push');
const G = require('../services/deep-games-logic');
const L = require('../services/ludo-logic');

const KINDS = ['chess', 'brain', 'ludo'];
const RESULT_TEXT = {
  checkmate: 'by checkmate', timeout: 'on time', resign: 'by resignation',
  stalemate: 'Draw by stalemate', repetition: 'Draw by repetition', insufficient: 'Draw, not enough pieces to mate', fifty_moves: 'Draw by the 50-move rule',
};

async function loadConnection(connectionId, me) {
  const conn = await prisma.connection.findUnique({ where: { id: connectionId }, select: { id: true, userAId: true, userBId: true, isActive: true, userA: { select: { alias: true } }, userB: { select: { alias: true } } } });
  if (!conn || (conn.userAId !== me && conn.userBId !== me)) return null;
  const otherId = conn.userAId === me ? conn.userBId : conn.userAId;
  const blocked = await prisma.block.findFirst({ where: { OR: [{ blockerId: me, blockedId: otherId }, { blockerId: otherId, blockedId: me }] } });
  if (blocked) return null;
  return { conn: conn, otherId: otherId, myAlias: (conn.userAId === me ? conn.userA : conn.userB).alias || 'Your match', otherAlias: (conn.userAId === me ? conn.userB : conn.userA).alias || 'Your match' };
}
function players(conn) { return [conn.userAId, conn.userBId]; }

// Version-checked update: only one change wins if two arrive together.
async function save(g, data) {
  const r = await prisma.deepGame.updateMany({ where: { id: g.id, version: g.version }, data: Object.assign({}, data, { version: g.version + 1 }) });
  if (r.count !== 1) return null;
  return prisma.deepGame.findUnique({ where: { id: g.id } });
}
// Chat card for an invite or result. Plain readable text, so older app versions just
// show it as a message; newer versions see type 'game' and draw a tappable card that
// opens the latest game of that kind in the connection.
async function chatCard(connectionId, senderId, gameId, kind, event, text) {
  try {
    await prisma.message.create({ data: { connectionId: connectionId, senderId: senderId, type: 'game', content: text } });
  } catch (e) { /* a card must never break the game */ }
}

// Bring a game up to date: expire stale invites, end games where a clock ran out.
async function refresh(g, info) {
  const now = Date.now();
  if (g.kind === 'chess' && g.status === 'invited' && now - new Date(g.createdAt).getTime() > G.INVITE_MS) {
    const n = await save(g, { status: 'expired' });
    return n || prisma.deepGame.findUnique({ where: { id: g.id } });
  }
  if (g.kind === 'ludo' && g.status === 'active' && now - new Date(g.updatedAt || g.createdAt).getTime() > L.IDLE_MS) {
    const n = await save(g, { status: 'expired' });
    return n || prisma.deepGame.findUnique({ where: { id: g.id } });
  }
  const t = G.timeoutUpdate(g, now);
  if (t) {
    const n = await save(g, t);
    if (n) { await announceChess(n, info); return n; }
    return prisma.deepGame.findUnique({ where: { id: g.id } });
  }
  return g;
}
async function announceChess(g, info) {
  const names = {}; names[info.conn.userAId] = (info.conn.userA && info.conn.userA.alias) || 'Player'; names[info.conn.userBId] = (info.conn.userB && info.conn.userB.alias) || 'Player';
  const nMoves = Math.ceil(((g.moves || []).length) / 2);
  const text = g.winnerId
    ? '\u265F\uFE0F ' + names[g.winnerId] + ' won ' + RESULT_TEXT[g.result] + ' (' + nMoves + ' moves)'
    : '\u265F\uFE0F ' + (RESULT_TEXT[g.result] || 'Draw') + ' (' + nMoves + ' moves)';
  await chatCard(g.connectionId, g.winnerId || g.createdBy, g.id, 'chess', 'result', text);
}

function view(g, me, info) {
  const base = { id: g.id, kind: g.kind, status: g.status, result: g.result, winnerId: g.winnerId, createdBy: g.createdBy, version: g.version, connectionId: g.connectionId, me: me, otherAlias: info.otherAlias };
  if (g.kind === 'chess') {
    return Object.assign(base, {
      whiteId: g.whiteId, blackId: g.blackId,
      myColour: me === g.whiteId ? 'w' : me === g.blackId ? 'b' : null,
      fen: g.fen, moves: (g.moves || []).map(function (m) { return { san: m.san, from: m.from, to: m.to }; }),
      turn: g.fen ? G.turnOf(g) : null,
      clocks: g.status === 'active' ? G.liveClocks(g, Date.now()) : { w: g.whiteMs, b: g.blackMs },
      inviteExpiresAt: g.status === 'invited' ? new Date(new Date(g.createdAt).getTime() + G.INVITE_MS) : null,
      serverNow: Date.now(),
    });
  }
  if (g.kind === 'ludo') {
    const ls = g.state;
    const mySeat = ls.order.indexOf(me);
    const myTurn = g.status === 'active' && ls.turn === me;
    return Object.assign(base, {
      mySeat: mySeat, tokens: { mine: ls.tokens[me], theirs: ls.tokens[info.otherId] },
      myTurn: myTurn, die: ls.die, rolled: ls.rolled,
      movable: myTurn && ls.rolled ? L.movable(ls, me, ls.die) : [],
      events: ls.events || [], home: { mine: L.homeCount(ls, me), theirs: L.homeCount(ls, info.otherId) },
      tokensEach: L.TOKENS,
    });
  }
  const st = g.state || { qs: [], answers: {} };
  const mineA = st.answers[me] || { picks: [] };
  const otherA = st.answers[info.otherId] || { picks: [] };
  const out = Object.assign(base, {
    questions: G.brainQuestions(st), secondsPerQuestion: G.BRAIN_Q_MS / 1000,
    myAnswered: mineA.picks.length, otherAnswered: otherA.picks.length,
  });
  if (g.status === 'finished') {
    out.results = { mine: G.scoreBrain(st, me), theirs: G.scoreBrain(st, info.otherId) };
    out.review = G.brainReview(st, [me, info.otherId]).map(function (r) { return { index: r.index, text: r.text, options: r.options, correct: r.correct, myPick: r.picks[me], theirPick: r.picks[info.otherId] }; });
    out.disclaimer = 'Just for fun. The IQ-style estimate is not a real IQ test.';
  }
  return out;
}

function ludoNames(info, me) { const n = {}; n[me] = info.myAlias; n[info.otherId] = info.otherAlias; return n; }
// "Your turn" push for Ludo, at most once every 2 minutes per player per game.
async function ludoTurnPush(g, info) {
  const st = g.state;
  if (!st || g.status !== 'active') return;
  const to = st.turn;
  const last = (st.notifiedAt && st.notifiedAt[to]) || 0;
  if (Date.now() - last < 2 * 60 * 1000) return;
  const fromName = to === info.otherId ? info.myAlias : info.otherAlias;
  notify(to, 'game_invite', 'Your turn in Ludo', fromName + ' has played. Your move.', { connectionId: info.conn.id, screen: 'deep', gameId: g.id }).catch(function () {});
  const st2 = JSON.parse(JSON.stringify(st)); st2.notifiedAt = st2.notifiedAt || {}; st2.notifiedAt[to] = Date.now();
  await save(g, { state: st2 });
}

async function deepGameRoutes(app) {
  // Start a game. Chess: an invite the other person must join within 3 minutes.
  // Brain Duel: starts straight away; both play whenever they like.
  app.post('/invite', { preHandler: [app.authenticate] }, async (request, reply) => {
    const me = request.user.id;
    const b = request.body || {};
    if (KINDS.indexOf(b.kind) === -1) return reply.code(400).send({ error: 'Unknown game.' });
    const info = await loadConnection(String(b.connectionId || ''), me);
    if (!info || !info.conn.isActive) return reply.code(404).send({ error: 'Connection not found.' });

    const open = await prisma.deepGame.findMany({ where: { connectionId: info.conn.id, kind: b.kind, status: { in: ['invited', 'active'] } }, orderBy: { createdAt: 'desc' } });
    for (const g0 of open) {
      const g = await refresh(g0, info);
      if (g.status === 'invited' || g.status === 'active') return { game: view(g, me, info), existing: true };
    }

    const data = { connectionId: info.conn.id, kind: b.kind, createdBy: me };
    if (b.kind === 'brain') { data.status = 'active'; data.state = G.pickBrain(Math.random); }
    else if (b.kind === 'ludo') { data.status = 'active'; data.state = L.startLudo([me, info.otherId]); }
    else data.status = 'invited';
    const g = await prisma.deepGame.create({ data: data });

    if (b.kind === 'chess') {
      await chatCard(info.conn.id, me, g.id, 'chess', 'invite', '\u265F\uFE0F ' + info.myAlias + ' challenged you to live chess (10 minutes each). Join within 3 minutes.');
      notify(info.otherId, 'game_invite', info.myAlias + ' challenged you to chess', 'Open your chat to join. The invite lasts 3 minutes.', { connectionId: info.conn.id, screen: 'deep', gameId: g.id }).catch(function () {});
    } else if (b.kind === 'ludo') {
      await chatCard(info.conn.id, me, g.id, 'ludo', 'invite', '\uD83C\uDFB2 ' + info.myAlias + ' started a quick game of Ludo (2 tokens each). Take your turns whenever you like.');
      notify(info.otherId, 'game_invite', info.myAlias + ' started a game of Ludo', 'Take your turn whenever you like.', { connectionId: info.conn.id, screen: 'deep', gameId: g.id }).catch(function () {});
    } else {
      await chatCard(info.conn.id, me, g.id, 'brain', 'invite', '\uD83E\uDDE0 ' + info.myAlias + ' started a Brain Duel: 15 puzzles each. Results unlock when you both finish.');
      notify(info.otherId, 'game_invite', info.myAlias + ' started a Brain Duel', 'Play your 15 puzzles to see who wins.', { connectionId: info.conn.id, screen: 'deep', gameId: g.id }).catch(function () {});
    }
    return { game: view(g, me, info) };
  });

  // Recent games in a connection (for the Games sheet).
  app.get('/connection/:connectionId', { preHandler: [app.authenticate] }, async (request, reply) => {
    const me = request.user.id;
    const info = await loadConnection(request.params.connectionId, me);
    if (!info) return reply.code(404).send({ error: 'Connection not found.' });
    const list = await prisma.deepGame.findMany({ where: { connectionId: info.conn.id }, orderBy: { createdAt: 'desc' }, take: 10 });
    const out = [];
    for (const g0 of list) { const g = await refresh(g0, info); out.push({ id: g.id, kind: g.kind, status: g.status, result: g.result, winnerId: g.winnerId, createdBy: g.createdBy, createdAt: g.createdAt }); }
    return { games: out };
  });

  // Game state. ?v=<version>: if unchanged, returns { unchanged: true } (cheap for live polling).
  app.get('/:id', { preHandler: [app.authenticate] }, async (request, reply) => {
    const me = request.user.id;
    const g0 = await prisma.deepGame.findUnique({ where: { id: request.params.id } });
    if (!g0) return reply.code(404).send({ error: 'Game not found.' });
    const info = await loadConnection(g0.connectionId, me);
    if (!info) return reply.code(404).send({ error: 'Game not found.' });
    const g = await refresh(g0, info);
    const v = request.query && request.query.v;
    if (v !== undefined && String(g.version) === String(v) && g.kind === 'chess') {
      return { unchanged: true, version: g.version, clocks: g.status === 'active' ? G.liveClocks(g, Date.now()) : { w: g.whiteMs, b: g.blackMs }, serverNow: Date.now() };
    }
    return { game: view(g, me, info) };
  });

  app.post('/:id/accept', { preHandler: [app.authenticate] }, async (request, reply) => {
    const me = request.user.id;
    const g0 = await prisma.deepGame.findUnique({ where: { id: request.params.id } });
    if (!g0 || g0.kind !== 'chess') return reply.code(404).send({ error: 'Game not found.' });
    const info = await loadConnection(g0.connectionId, me);
    if (!info) return reply.code(404).send({ error: 'Game not found.' });
    const g = await refresh(g0, info);
    if (g.status === 'active') return { game: view(g, me, info) };
    if (g.status !== 'invited') return reply.code(400).send({ error: g.status === 'expired' ? 'This invite has expired. Send a new challenge.' : 'This game has ended.' });
    if (g.createdBy === me) return reply.code(400).send({ error: 'Waiting for the other person to join.' });
    const n = await save(g, G.startChess({ createdBy: g.createdBy, playerIds: players(info.conn) }, Math.random, Date.now()));
    const fresh = n || await prisma.deepGame.findUnique({ where: { id: g.id } });
    return { game: view(fresh, me, info) };
  });

  app.post('/:id/decline', { preHandler: [app.authenticate] }, async (request, reply) => {
    const me = request.user.id;
    const g = await prisma.deepGame.findUnique({ where: { id: request.params.id } });
    if (!g) return reply.code(404).send({ error: 'Game not found.' });
    const info = await loadConnection(g.connectionId, me);
    if (!info) return reply.code(404).send({ error: 'Game not found.' });
    if (g.status !== 'invited') return { status: g.status };
    await save(g, { status: 'declined' });
    return { status: 'declined' };
  });

  app.post('/:id/move', { preHandler: [app.authenticate] }, async (request, reply) => {
    const me = request.user.id;
    const g0 = await prisma.deepGame.findUnique({ where: { id: request.params.id } });
    if (!g0 || g0.kind !== 'chess') return reply.code(404).send({ error: 'Game not found.' });
    const info = await loadConnection(g0.connectionId, me);
    if (!info) return reply.code(404).send({ error: 'Game not found.' });
    const r = G.applyMove(g0, me, request.body || {}, Date.now());
    if (r.error) return reply.code(400).send({ error: r.error, game: view(g0, me, info) });
    const n = await save(g0, r.update);
    if (!n) { const cur = await prisma.deepGame.findUnique({ where: { id: g0.id } }); return reply.code(409).send({ error: 'The board changed. Try again.', game: view(cur, me, info) }); }
    if (n.status === 'finished') await announceChess(n, info);
    return { game: view(n, me, info), timedOut: !!r.timedOut };
  });

  app.post('/:id/resign', { preHandler: [app.authenticate] }, async (request, reply) => {
    const me = request.user.id;
    const g0 = await prisma.deepGame.findUnique({ where: { id: request.params.id } });
    if (!g0 || g0.kind !== 'chess') return reply.code(404).send({ error: 'Game not found.' });
    const info = await loadConnection(g0.connectionId, me);
    if (!info) return reply.code(404).send({ error: 'Game not found.' });
    const g = await refresh(g0, info);
    if (g.status !== 'active') return { game: view(g, me, info) };
    const cl = G.liveClocks(g, Date.now());
    const n = await save(g, { status: 'finished', result: 'resign', winnerId: me === g.whiteId ? g.blackId : g.whiteId, whiteMs: cl.w, blackMs: cl.b, turnStartedAt: null });
    if (n) await announceChess(n, info);
    return { game: view(n || g, me, info) };
  });

  // Ludo: roll the dice (server-side, so nobody can fake a roll).
  app.post('/:id/roll', { preHandler: [app.authenticate] }, async (request, reply) => {
    const me = request.user.id;
    const g0 = await prisma.deepGame.findUnique({ where: { id: request.params.id } });
    if (!g0 || g0.kind !== 'ludo') return reply.code(404).send({ error: 'Game not found.' });
    const info = await loadConnection(g0.connectionId, me);
    if (!info) return reply.code(404).send({ error: 'Game not found.' });
    const g = await refresh(g0, info);
    if (g.status !== 'active') return { game: view(g, me, info) };
    const st = JSON.parse(JSON.stringify(g.state));
    const r = L.roll(st, me, Math.random, ludoNames(info, me));
    if (r.error) return reply.code(400).send({ error: r.error, game: view(g, me, info) });
    const n = await save(g, { state: st });
    if (!n) { const cur = await prisma.deepGame.findUnique({ where: { id: g.id } }); return reply.code(409).send({ error: 'Please try again.', game: view(cur, me, info) }); }
    if (r.passed) await ludoTurnPush(n, info);
    return { game: view(n, me, info), passed: !!r.passed };
  });

  // Ludo: move one token after rolling. Body: { token: 0 | 1 }
  app.post('/:id/ludo-move', { preHandler: [app.authenticate] }, async (request, reply) => {
    const me = request.user.id;
    const g0 = await prisma.deepGame.findUnique({ where: { id: request.params.id } });
    if (!g0 || g0.kind !== 'ludo') return reply.code(404).send({ error: 'Game not found.' });
    const info = await loadConnection(g0.connectionId, me);
    if (!info) return reply.code(404).send({ error: 'Game not found.' });
    if (g0.status !== 'active') return { game: view(g0, me, info) };
    const st = JSON.parse(JSON.stringify(g0.state));
    const r = L.move(st, me, (request.body || {}).token, ludoNames(info, me));
    if (r.error) return reply.code(400).send({ error: r.error, game: view(g0, me, info) });
    const n = await save(g0, r.winnerId ? { state: st, status: 'finished', winnerId: r.winnerId, result: 'home' } : { state: st });
    if (!n) { const cur = await prisma.deepGame.findUnique({ where: { id: g0.id } }); return reply.code(409).send({ error: 'Please try again.', game: view(cur, me, info) }); }
    if (r.winnerId) {
      const text = '\uD83C\uDFB2 ' + info.myAlias + ' won Ludo (' + L.homeCount(st, me) + '\u2013' + L.homeCount(st, info.otherId) + ' tokens home)';
      await chatCard(info.conn.id, me, g0.id, 'ludo', 'result', text);
      notify(info.otherId, 'game_invite', info.myAlias + ' won Ludo', 'Fancy a rematch?', { connectionId: info.conn.id, screen: 'deep', gameId: g0.id }).catch(function () {});
    } else if (!r.extra) {
      await ludoTurnPush(n, info);
    }
    return { game: view(n, me, info) };
  });

  // Brain Duel: answer one question (in order). Body: { index, pick, ms } (pick -1 = ran out of time).
  app.post('/:id/answer', { preHandler: [app.authenticate] }, async (request, reply) => {
    const me = request.user.id;
    const g = await prisma.deepGame.findUnique({ where: { id: request.params.id } });
    if (!g || g.kind !== 'brain') return reply.code(404).send({ error: 'Game not found.' });
    const info = await loadConnection(g.connectionId, me);
    if (!info) return reply.code(404).send({ error: 'Game not found.' });
    if (g.status !== 'active') return { game: view(g, me, info) };
    const b = request.body || {};
    const st = JSON.parse(JSON.stringify(g.state));
    const r = G.recordAnswer(st, me, b.index, b.pick, b.ms);
    if (r.error) return reply.code(400).send({ error: r.error });
    if (r.ignored) return { game: view(g, me, info) };
    const both = players(info.conn).every(function (id) { return st.answers[id] && st.answers[id].doneAt; });
    const n = await save(g, both ? { state: st, status: 'finished' } : { state: st });
    if (!n) { const cur = await prisma.deepGame.findUnique({ where: { id: g.id } }); return reply.code(409).send({ error: 'Please try again.', game: view(cur, me, info) }); }
    if (both) {
      const mine = G.scoreBrain(st, me), theirs = G.scoreBrain(st, info.otherId);
      const text = '\uD83E\uDDE0 Brain Duel results: ' + info.myAlias + ' ' + mine.right + '/' + mine.total + ' \u00B7 ' + info.otherAlias + ' ' + theirs.right + '/' + theirs.total + '. Tap to compare.';
      await chatCard(info.conn.id, me, g.id, 'brain', 'result', text);
      notify(info.otherId, 'game_invite', 'Brain Duel results are in', info.myAlias + ' has finished. See how you compare.', { connectionId: info.conn.id, screen: 'deep', gameId: g.id }).catch(function () {});
    } else if (r.done) {
      notify(info.otherId, 'game_invite', info.myAlias + ' finished the Brain Duel', 'Play your puzzles to unlock the results.', { connectionId: info.conn.id, screen: 'deep', gameId: g.id }).catch(function () {});
    }
    return { game: view(n, me, info) };
  });
}

module.exports = deepGameRoutes;
