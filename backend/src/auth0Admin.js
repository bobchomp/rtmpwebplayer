// The admin panel's link to Auth0: creating users' logins, setting
// passwords, making "set your password" links and marking emails as
// verified. Uses Auth0's Management API through a Machine to Machine
// application (AUTH0_MGMT_CLIENT_ID / AUTH0_MGMT_CLIENT_SECRET) with the
// read:users, create:users, update:users, delete:users and
// create:user_tickets permissions.
//
// Production and dev share one Auth0 tenant, so a login made here works on
// both sign-in pages; each site's own user list decides who gets in. For
// the same reason, disabling someone in the panel doesn't block their Auth0
// login (that would lock them out of the other site too).
//
// AUTH0_MGMT_DOMAIN: the tenant's own domain (xxx.auth0.com), needed only
// if AUTH0_DOMAIN is a custom domain. AUTH0_DB_CONNECTION: the database
// connection's name, if it isn't Auth0's default.

const crypto = require('crypto');

const DEFAULT_CONNECTION = 'Username-Password-Authentication';
// How long a "set your password" link works.
const LINK_LIFETIME_S = 7 * 24 * 60 * 60;

function domain() {
  return process.env.AUTH0_MGMT_DOMAIN || process.env.AUTH0_DOMAIN || '';
}

// Like auth0.js, an explicit scheme is accepted so this can be tested
// against a local stand-in for Auth0.
function baseUrl() {
  const d = domain();
  return d.includes('://') ? d.replace(/\/$/, '') : `https://${d}`;
}

function connection() {
  return process.env.AUTH0_DB_CONNECTION || DEFAULT_CONNECTION;
}

function isConfigured() {
  return !!(domain() && process.env.AUTH0_MGMT_CLIENT_ID && process.env.AUTH0_MGMT_CLIENT_SECRET);
}

let cachedToken = null; // { token, expiresAt }

async function token() {
  if (cachedToken && cachedToken.expiresAt > Date.now() + 60 * 1000) return cachedToken.token;
  const res = await fetch(`${baseUrl()}/oauth/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      grant_type: 'client_credentials',
      client_id: process.env.AUTH0_MGMT_CLIENT_ID,
      client_secret: process.env.AUTH0_MGMT_CLIENT_SECRET,
      audience: `${baseUrl()}/api/v2/`,
    }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`Auth0 refused the admin panel's credentials (${body.error_description || res.status}). Check AUTH0_MGMT_CLIENT_ID and AUTH0_MGMT_CLIENT_SECRET.`);
  cachedToken = { token: body.access_token, expiresAt: Date.now() + (body.expires_in || 3600) * 1000 };
  return cachedToken.token;
}

// Auth0's own error messages (such as a password that's too weak) are
// passed on as they are, since they say exactly what's wrong.
async function call(method, path, body) {
  const res = await fetch(`${baseUrl()}/api/v2${path}`, {
    method,
    headers: { Authorization: `Bearer ${await token()}`, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (res.status === 204) return null;
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.message || data.error || `Auth0 error ${res.status}`);
    err.status = res.status;
    throw err;
  }
  return data;
}

// The login for an email in our database connection, or null.
async function findLogin(email) {
  const list = await call('GET', `/users-by-email?email=${encodeURIComponent(email)}`);
  return (list || []).find((u) => (u.identities || []).some((i) => i.connection === connection())) || null;
}

function describe(login) {
  if (!login) return { exists: false };
  return {
    exists: true,
    id: login.user_id,
    emailVerified: !!login.email_verified,
    blocked: !!login.blocked,
    lastLogin: login.last_login || null,
    logins: login.logins_count || 0,
    createdAt: login.created_at || null,
  };
}

// A password nobody knows, for a login whose owner will set their own
// through a link.
function unusablePassword() {
  return `${crypto.randomBytes(24).toString('base64url')}!Aa1`;
}

async function createLogin({ email, name, password, verified }) {
  return call('POST', '/users', {
    connection: connection(),
    email,
    name: name || undefined,
    password: password || unusablePassword(),
    email_verified: !!verified,
    verify_email: false,
  });
}

async function setPassword(loginId, password) {
  return call('PATCH', `/users/${encodeURIComponent(loginId)}`, { password, connection: connection() });
}

async function markVerified(loginId) {
  return call('PATCH', `/users/${encodeURIComponent(loginId)}`, { email_verified: true });
}

async function changeEmail(loginId, email, verified) {
  return call('PATCH', `/users/${encodeURIComponent(loginId)}`, {
    email, email_verified: !!verified, verify_email: false, connection: connection(),
  });
}

// A "set your password" link. Opening it and choosing a password also
// marks the email as verified, since only its owner could open it.
async function passwordLink(loginId, resultUrl) {
  const data = await call('POST', '/tickets/password-change', {
    user_id: loginId,
    result_url: resultUrl,
    ttl_sec: LINK_LIFETIME_S,
    mark_email_as_verified: true,
  });
  return data.ticket;
}

// Has Auth0 email the person a "set your password" link itself, using the
// sign-in application (Auth0's built-in email; fine for a handful of users,
// but it can land in spam).
async function emailPasswordLink(email) {
  const res = await fetch(`${baseUrl()}/dbconnections/change_password`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ client_id: process.env.AUTH0_CLIENT_ID, email, connection: connection() }),
  });
  if (!res.ok) throw new Error(`Auth0 couldn't send the email (${res.status}).`);
}

async function deleteLogin(loginId) {
  return call('DELETE', `/users/${encodeURIComponent(loginId)}`);
}

module.exports = {
  deleteLogin,
  isConfigured, findLogin, describe, createLogin, setPassword, markVerified, changeEmail,
  passwordLink, emailPasswordLink, LINK_LIFETIME_S,
};
