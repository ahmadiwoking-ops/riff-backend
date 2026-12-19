require('dotenv').config();
const Fastify = require('fastify');
const cors = require('@fastify/cors');
const jwt = require('@fastify/jwt');
const rateLimit = require('@fastify/rate-limit');
const multipart = require('@fastify/multipart');
const { Server } = require('socket.io');
const http = require('http');
const prisma = require('./db');
const presence = require('./services/presence');

async function start() {
  try { await prisma.$connect(); console.log('Database connected successfully'); }
  catch (err) { console.error('Database connection failed:', err.message); }

  const httpServer = http.createServer();
  const io = new Server(httpServer, {
    cors: { origin: [process.env.CORS_ORIGIN || 'http://localhost:3001', 'https://riff-app.co.uk'], credentials: true },
    transports: ['websocket', 'polling'],
  });

  const app = Fastify({ bodyLimit: 25 * 1024 * 1024, logger: true, trustProxy: true, serverFactory: (handler) => { httpServer.on('request', handler); return httpServer; } });

  await app.register(cors, { origin: true, credentials: true });
  // The old fallback is in this repo history, so anyone could forge a token
  // for any account. Fail loudly instead of silently trusting a known value.
  if (!process.env.JWT_SECRET || process.env.JWT_SECRET.length < 32) {
    throw new Error('JWT_SECRET is not set, or is shorter than 32 characters.');
  }
  await app.register(jwt, { secret: process.env.JWT_SECRET, sign: { expiresIn: '7d' } });
  // Per internet address. 600 a minute: phones on the same Wi-Fi share it, and live chess polls every second.
  await app.register(rateLimit, { max: 600, timeWindow: '1 minute' });
  await app.register(multipart, { limits: { fileSize: 10 * 1024 * 1024 } });

  app.decorate('prisma', prisma);
  app.decorate('io', io);
  app.decorate('authenticate', async function (request, reply) {
    var signedIn = false;
    try { await request.jwtVerify(); signedIn = true; } catch { reply.status(401).send({ error: 'Unauthorized' }); }
    // Online status: remember when each person was last active (written at most once a minute).
    if (signedIn) { try { presence.touch(request.user && request.user.id); } catch (e) {} }
  });

  app.get('/', async () => ({ status: 'ok', service: 'riff-api', version: '2.0.0' }));
  app.get('/health', async () => {
    try { await prisma.$queryRaw`SELECT 1`; return { status: 'healthy', db: 'connected', timestamp: new Date().toISOString() }; }
    catch (err) { return { status: 'unhealthy', db: err.message }; }
  });

  app.register(require('./routes/auth'), { prefix: '/api/auth' });
  app.register(require('./routes/questions'), { prefix: '/api/questions' });
  app.register(require('./routes/connections'), { prefix: '/api/connections' });
  app.register(require('./routes/messages'), { prefix: '/api/messages' });
  app.register(require('./routes/circles'), { prefix: '/api/circles' });
  app.register(require('./routes/games'), { prefix: '/api/games' });
  app.register(require('./routes/voice'), { prefix: '/api/voice' });
  app.register(require('./routes/photos'), { prefix: '/api/photos' });
  app.register(require('./routes/users'), { prefix: '/api/users' });
  app.register(require('./routes/bot'), { prefix: '/api/bot' });
  app.register(require('./routes/admin'), { prefix: '/api/admin' });
  app.register(require('./routes/notifications'), { prefix: '/api/notifications' });
  app.register(require('./routes/waitlist'), { prefix: '/api/waitlist' });
  app.register(require('./routes/debates'), { prefix: '/api/debates' });
  app.register(require('./routes/subscriptions'), { prefix: '/api/subscriptions' });
  app.register(require('./routes/verification'), { prefix: '/api/verification' });
  app.register(require('./routes/bot-connection'), { prefix: '/api/bot-connection' });
  app.register(require('./routes/safety'), { prefix: '/api/safety' });
  app.register(require('./routes/parallel-lives'), { prefix: '/api/parallel-lives' });
  app.register(require('./routes/revenuecat'), { prefix: '/api/revenuecat' });
  app.register(require('./routes/admin-email'), { prefix: '/api/email' });
  app.register(require('./routes/community'), { prefix: '/api/community' });
  app.register(require('./routes/deep-games'), { prefix: '/api/deep-games' });
  app.register(require('./routes/circle-games'), { prefix: '/api/circle-games' });
  app.register(require('./routes/partners'), { prefix: '/api/partners' });
  app.register(require('./routes/admin-delete'), { prefix: '/api/admin-delete' });

  io.on('connection', (socket) => {
    socket.on('join:connection', (id) => socket.join('connection:' + id));
    socket.on('join:circle', (id) => socket.join('circle:' + id));
    socket.on('message:send', async (data) => {
      try {
        const message = await prisma.message.create({
          data: { connectionId: data.connectionId, circleId: data.circleId, senderId: socket.userId, type: data.type || 'text', content: data.content },
          include: { sender: { select: { alias: true } } },
        });
        if (data.connectionId) io.to('connection:' + data.connectionId).emit('message:new', message);
        if (data.circleId) io.to('circle:' + data.circleId).emit('message:new', message);
      } catch (err) { socket.emit('error', { message: 'Failed' }); }
    });
    socket.on('disconnect', () => {});
  });

  const port = parseInt(process.env.PORT || '3000');
  await app.listen({ port, host: '0.0.0.0' });
  app.log.info('Riff API v2.0.0 running on port ' + port);

  // Started after the API is listening. In-process, so it must move to its
  // own service if this is ever scaled to more than one instance.
  require('./services/match-nudge').start();
}

process.on('SIGTERM', async () => { await prisma.$disconnect(); process.exit(0); });
process.on('SIGINT', async () => { await prisma.$disconnect(); process.exit(0); });
start().catch((err) => { console.error('Failed to start:', err); process.exit(1); });
// redeploy Fri Jun 19 13:59:55 GMTDT 2026
