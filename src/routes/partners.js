// Partner programme applications from the website /partners page.
// Saved to PartnerApplication and emailed to the team (PARTNERS_EMAIL, default admin@).
// Spam protection as for the community form: honeypot, minimum time on page,
// length limits, per-IP and daily caps. The person's IP is not stored.
const prisma = require('../db');
const { sendEmail } = require('../services/email');

const TO = process.env.PARTNERS_EMAIL || 'admin@riff-app.co.uk';
const WINDOW_MS = 60 * 60 * 1000;
const PER_IP = 3;
const DAILY_CAP = 50;
const SIZES = ['Under 1,000', '1,000 to 10,000', '10,000 to 100,000', 'Over 100,000', 'In person / events'];
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

const hits = new Map();
let day = '', dayCount = 0;

function clientIp(request) {
  const fwd = String(request.headers['x-forwarded-for'] || '').split(',')[0].trim();
  return fwd || request.ip;
}
function clean(s, max) {
  return String(s || '').replace(/[\u0000-\u0008\u000B-\u001F\u007F]/g, '').trim().slice(0, max);
}
function esc(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

async function partnerRoutes(app) {
  app.get('/status', async () => ({ enabled: true }));

  app.post('/apply', async (request, reply) => {
    const b = request.body || {};
    if (b.website || (Number(b.openedMs) > 0 && Number(b.openedMs) < 4000)) return { status: 'sent' };

    const name = clean(b.name, 60);
    const email = clean(b.email, 120).toLowerCase();
    const platform = clean(b.platform, 200);
    const audience = clean(b.audience, 40);
    const message = clean(b.message, 1500);
    if (b.adult !== true) return reply.code(400).send({ error: 'Please confirm you are 18 or over.' });
    if (name.length < 2) return reply.code(400).send({ error: 'Please add your name.' });
    if (!EMAIL_RE.test(email)) return reply.code(400).send({ error: 'Please enter a valid email address.' });
    if (platform.length < 3) return reply.code(400).send({ error: 'Tell us where you would share Riff.' });
    if (SIZES.indexOf(audience) === -1) return reply.code(400).send({ error: 'Please choose an audience size.' });
    if (message.length < 20) return reply.code(400).send({ error: 'Please tell us a little more about how you would promote Riff.' });

    const ip = clientIp(request);
    const now = Date.now();
    const recent = (hits.get(ip) || []).filter((t) => now - t < WINDOW_MS);
    if (recent.length >= PER_IP) return reply.code(429).send({ error: 'You have already applied a few times. Please try again later.' });
    const today = new Date().toISOString().slice(0, 10);
    if (today !== day) { day = today; dayCount = 0; }
    if (dayCount >= DAILY_CAP) return reply.code(429).send({ error: 'We have had lots of applications today. Please try again tomorrow, or email admin@riff-app.co.uk.' });
    if (hits.size > 5000) hits.clear();
    recent.push(now); hits.set(ip, recent); dayCount++;

    const row = await prisma.partnerApplication.create({ data: { name, email, platform, audience, message } });

    const html = '<h2>New Riff partner application</h2>'
      + '<p><b>Name:</b> ' + esc(name) + '<br><b>Email:</b> ' + esc(email)
      + '<br><b>Where:</b> ' + esc(platform) + '<br><b>Audience:</b> ' + esc(audience) + '</p>'
      + '<p><b>How they would promote Riff:</b><br>' + esc(message).replace(/\n/g, '<br>') + '</p>'
      + '<p style="color:#888">Application id ' + esc(row.id) + '. Reply to them at the email above.</p>';
    const text = 'New Riff partner application\n\nName: ' + name + '\nEmail: ' + email + '\nWhere: ' + platform
      + '\nAudience: ' + audience + '\n\nHow they would promote Riff:\n' + message + '\n\nApplication id ' + row.id;
    try { await sendEmail(TO, 'Partner application: ' + name, html, text); }
    catch (e) { request.log.warn('[partners] email failed: ' + e.message); }

    return { status: 'sent' };
  });
}

module.exports = partnerRoutes;
