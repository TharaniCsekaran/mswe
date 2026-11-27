/**
 * Visiting-card QR popup: POST /api/connect (JSON)
 *   { name, email, phone, newsletter (bool), website (honeypot), source }
 *
 * The QR on MSWE's visiting card opens www.mswe.in/connect, which shows the
 * website with a popup asking for name, email and mobile. On submit this:
 *   1. saves the contact in Upstash Redis (shown on /admin.html, with CSV export)
 *   2. emails the details to info@mswe.in (MAIL_TO), Reply-To the person
 *   3. adds them to the newsletter if they ticked the box
 *   4. sends them a thank-you email from info@mswe.in
 * The submission counts as received if it was saved OR the email to MSWE went
 * out; the thank-you email never blocks it.
 */

'use strict';

const {
  getConfig, cleanLine, EMAIL_RE, makeRateLimiter, clientIp, requestOrigin,
  buildEmail, displayName, openSmtp, send, readBody, failureCode, HINTS, debugInfo,
} = require('./_lib/mail');
const { getStore } = require('./_lib/store');
const { thankYouEmail } = require('./_lib/newsletter');

const PHONE_RE = /^\+?[0-9][0-9 ()-]{5,23}$/;
const rateLimited = makeRateLimiter(5, 10 * 60e3); // 5 submissions per IP per 10 minutes

function validate(input) {
  const d = {
    name: cleanLine(input.name, 100),
    email: cleanLine(input.email, 150),
    phone: cleanLine(input.phone, 25),
    newsletter: input.newsletter === true,
    source: cleanLine(input.source, 60) || 'QR card',
  };
  if (d.name.length < 2) return { error: 'Please enter your name.' };
  if (!EMAIL_RE.test(d.email)) return { error: 'Please enter a valid email address.' };
  if (!PHONE_RE.test(d.phone) || d.phone.replace(/\D/g, '').length < 7) return { error: 'Please enter a valid mobile number.' };
  return { data: d };
}

function notifyEmail(cfg, d, meta) {
  const subject = `New connection: ${d.name} (${d.source})`;
  const lines = [
    'Someone connected with MSWE by scanning the visiting-card QR.',
    '',
    `Name:        ${d.name}`,
    `Email:       ${d.email}`,
    `Mobile:      ${d.phone}`,
    `Newsletter:  ${d.newsletter ? 'Yes, subscribed' : 'No'}`,
    `Source:      ${d.source}`,
  ];
  if (meta.repeat) lines.push(`Note:        they had connected before (visit ${meta.visits}).`);
  lines.push(
    '',
    meta.saved ? `Saved to the contact list on ${cfg.siteUrl}/admin.html`
      : 'NOT saved to the contact list (database unavailable); keep this email.',
    '',
    '--',
    `Received ${new Date().toUTCString()} | IP ${meta.ip}`,
    `Reply to this email to contact ${d.name}.`,
  );
  const text = lines.join('\n');
  return buildEmail({
    fromName: 'MSWE Website', from: cfg.from, to: cfg.to, subject, text,
    replyTo: `${displayName(d.name)} <${d.email}>`,
  });
}

async function handler(req, res) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return send(res, 405, 'Method not allowed.');
  }
  const cfg = getConfig();
  const origin = requestOrigin(req);
  if (origin && !cfg.origins.includes(origin)) {
    return send(res, 403, 'This form can only be submitted from the MSWE website.');
  }

  let input;
  try {
    input = await readBody(req, 4000);
  } catch {
    return send(res, 400, 'Invalid request.');
  }
  if (!input || typeof input !== 'object' || Array.isArray(input)) return send(res, 400, 'Invalid request.');

  // Honeypot: pretend success for bots
  if (String(input.website || '').trim() !== '') return send(res, 200, 'Thank you! We will be in touch soon.');

  const { data, error } = validate(input);
  if (error) return send(res, 422, error);

  const ip = clientIp(req);
  if (rateLimited(ip)) {
    return send(res, 429, 'Too many submissions from your connection. Please try again in a few minutes, or email info@mswe.in.');
  }

  const store = getStore();
  if (!store && !cfg.pass) {
    console.error('[mswe-connect] neither the database nor SMTP_PASS is set up');
    return send(res, 503, 'This form is being set up. Please email us at info@mswe.in.', 'not_configured',
      { hint: 'Connect the Upstash database and set SMTP_PASS in Vercel, then redeploy.' });
  }

  // 1. save the contact (and the newsletter sign-up if ticked)
  let saved = false;
  let meta = { repeat: false, visits: 1 };
  let sub = null;
  if (store) {
    try {
      const r = await store.saveContact(data);
      saved = true;
      meta = { repeat: !r.isNew, visits: r.contact.visits };
      if (data.newsletter) {
        const s = await store.add(data.email, data.source);
        sub = s.added ? s.sub : await store.get(data.email);
      }
    } catch (e) {
      console.error(`[mswe-connect] store error: ${e.message}`);
    }
  } else {
    console.error('[mswe-connect] database not connected: contact emailed only');
  }

  // 2. email MSWE, 3. thank the person (one SMTP login for both)
  let notified = false;
  let mailError = null;
  if (cfg.pass) {
    let session;
    try {
      session = await openSmtp(cfg);
      await session.sendMail(cfg.from, cfg.to, notifyEmail(cfg, data, { ...meta, saved, ip }));
      notified = true;
      try {
        await session.sendMail(cfg.from, data.email, thankYouEmail(cfg, data, sub).raw);
      } catch (e) {
        console.error(`[mswe-connect] thank-you email failed: ${e.message}`);
      }
    } catch (e) {
      mailError = e;
      console.error(`[mswe-connect] ${failureCode(e.message)} at "${e.stage}": ${e.message}`);
    }
    if (session) session.quit();
  } else {
    console.error('[mswe-connect] SMTP_PASS is not set: no emails sent');
  }

  if (!saved && !notified) {
    const code = mailError ? failureCode(mailError.message) : 'store_error';
    return send(res, 502, 'Sorry, we could not save your details right now. Please try again, or email info@mswe.in.', code,
      mailError ? { ...debugInfo(cfg, mailError), hint: HINTS[code] } : { hint: 'The contact database did not answer.' });
  }
  const first = data.name.split(' ')[0];
  return send(res, 200, `Thanks ${first}! We'll be in touch soon.`, null, null, {
    first, emailed: notified, subscribed: Boolean(sub),
  });
}

module.exports = handler;
module.exports._internal = { validate, notifyEmail };
