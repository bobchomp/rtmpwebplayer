// The app's own email, sent through Resend's API (resend.com): users'
// "set your password" links and the problem alerts in alerts.js.
//
// RESEND_API_KEY: an API key with sending access. EMAIL_FROM: the sender, on
// a domain verified in Resend, e.g. "RTMP Web Player <info@rossmackenzie.co.uk>".
// ALERT_EMAIL: who gets problem alerts (comma-separate several); the site
// admins in ADMIN_ACCOUNT when unset. With no key, the app sends nothing and
// the admin panel falls back to Auth0's own email.

const emailLog = require('./emailLog');

const RESEND_URL = 'https://api.resend.com/emails';

function isConfigured() {
  return !!(process.env.RESEND_API_KEY && process.env.EMAIL_FROM);
}

function alertRecipients() {
  return (process.env.ALERT_EMAIL || process.env.ADMIN_ACCOUNT || '')
    .split(',').map((e) => e.trim()).filter(Boolean);
}

function escapeHtml(text) {
  return String(text).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

// A plain email with the same words as HTML: paragraphs, with any https://
// address made a link.
function toHtml(text) {
  return text.split(/\n{2,}/).map((para) => {
    const safe = escapeHtml(para).replace(/https:\/\/[^\s<]+/g, (url) => `<a href="${url}">${url}</a>`);
    return `<p style="margin:0 0 14px">${safe.replace(/\n/g, '<br>')}</p>`;
  }).join('');
}

// Sends one email. to: an address or a list. kind: 'invite', 'alert' or
// 'test', for the admin panel's Emails list. Throws with Resend's reason.
async function send({ to, subject, text, kind }) {
  if (!isConfigured()) throw new Error('Email isn\'t set up (RESEND_API_KEY and EMAIL_FROM).');
  try {
    const result = await deliver({ to, subject, text });
    emailLog.record({ to, subject, kind, ok: true, id: result && result.id });
    return result;
  } catch (err) {
    emailLog.record({ to, subject, kind, ok: false, error: err.message });
    throw err;
  }
}

async function deliver({ to, subject, text }) {
  const res = await fetch(RESEND_URL, {
    method: 'POST',
    headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      from: process.env.EMAIL_FROM,
      to: Array.isArray(to) ? to : [to],
      subject,
      text,
      html: `<div style="font:15px/1.5 -apple-system,'Segoe UI',Roboto,sans-serif;color:#13242e;max-width:560px">${toHtml(text)}</div>`,
    }),
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) {
    let reason = `${res.status}`;
    try { const body = await res.json(); if (body && body.message) reason = body.message; } catch (e) { /* not JSON */ }
    throw new Error(`Resend said: ${reason}`);
  }
  return res.json().catch(() => ({}));
}

// A new user's "set your password" link.
function sendPasswordLink({ to, name, orgName, link, siteUrl }) {
  const hello = name ? `Hello ${name.split(' ')[0]},` : 'Hello,';
  const what = orgName ? ` for ${orgName}` : '';
  return send({
    to,
    kind: 'invite',
    subject: 'Set your password for the RTMP Web Player',
    text: [
      hello,
      `You have an account${what} on the RTMP Web Player, which streams services and events to your website, YouTube and Facebook.`,
      `Choose your password here (the link works for 7 days):\n${link}`,
      `After that, sign in at ${siteUrl}/login with this email address.`,
      'If you weren\'t expecting this, you can ignore it.',
      'Ross Mackenzie\nstream.rossmackenzie.co.uk',
    ].join('\n\n'),
  });
}

module.exports = { isConfigured, alertRecipients, send, sendPasswordLink };
