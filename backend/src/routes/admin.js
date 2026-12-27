// The admin panel's API (/api/admin), for site admins only (ADMIN_ACCOUNT).
// See users.js for users and organisations, and activity.js for the log.

const express = require('express');
const { readDb } = require('../db');
const users = require('../users');
const activity = require('../activity');
const auth0Admin = require('../auth0Admin');
const mailer = require('../mailer');
const emailLog = require('../emailLog');
const health = require('../health');
const announcement = require('../announcement');
const { sharedStore } = require('../sessionStore');
const orgAdmin = require('../orgAdmin');
const stats = require('./stats');
const { requireSiteAdmin } = require('../authMiddleware');

const router = express.Router();
router.use(requireSiteAdmin);
router.use((req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });

router.get('/users', (req, res) => {
  const db = readDb();
  const store = sharedStore();
  const list = users.allUsers(db)
    .map((u) => Object.assign(users.describe(db, u), { signIns: store.countForUser(u.id) }))
    .sort((a, b) => (a.org.name || a.email).localeCompare(b.org.name || b.email));
  res.json({ users: list, orgs: users.listOrgs(db), features: users.FEATURES, auth0: auth0Admin.isConfigured(), mail: mailer.isConfigured() });
});

function loginLandingUrl(req) {
  return `${req.protocol}://${req.get('host')}/login`;
}

function siteUrl(req) {
  return `${req.protocol}://${req.get('host')}`;
}

// Emails a set-password link: from the app itself when email is set up
// (mailer.js), otherwise Auth0's own email, which makes its own link.
// Returns the Activity note.
async function emailLink(req, user, link) {
  if (mailer.isConfigured()) {
    const org = users.getOrg(readDb(), user.org) || {};
    await mailer.sendPasswordLink({ to: user.email, name: user.name, orgName: org.name, link, siteUrl: siteUrl(req) });
    return 'emailed them a set-password link';
  }
  await auth0Admin.emailPasswordLink(user.email);
  return 'Auth0 emailed them a set-password link';
}

// Adding a user also makes their Auth0 login, when the panel has Auth0
// access. body.login: { mode: 'link' | 'password', password, verified }.
// 'link' gives back a "set your password" link (and can have Auth0 email
// it); 'password' sets the password now. If a login for the email already
// exists (made for another site on the same Auth0), it's used as it is.
router.post('/users', async (req, res) => {
  const body = req.body || {};
  const login = body.login || {};
  const email = users.normaliseEmail(body.email);
  if (users.findUserByEmail(readDb(), email)) return res.status(400).json({ error: 'There\'s already a user with that email.' });

  let result = null;
  let link = null;
  let loginNote = '';
  try {
    if (auth0Admin.isConfigured() && login.mode) {
      if (login.mode === 'password' && !login.password) return res.status(400).json({ error: 'Enter a password, or choose to send a link instead.' });
      let existing = await auth0Admin.findLogin(email);
      if (existing) {
        loginNote = 'Used their existing login';
        if (login.mode === 'password') await auth0Admin.setPassword(existing.user_id, login.password);
        if (login.verified) await auth0Admin.markVerified(existing.user_id);
      } else {
        existing = await auth0Admin.createLogin({
          email, name: body.name, password: login.mode === 'password' ? login.password : null,
          verified: !!login.verified,
        });
        loginNote = login.mode === 'password' ? 'Login made with a password' : 'Login made';
      }
      if (login.mode === 'link') {
        link = await auth0Admin.passwordLink(existing.user_id, loginLandingUrl(req));
      }
      if (login.verified) loginNote += '; email marked verified';
    }
  } catch (err) {
    return res.status(400).json({ error: `Auth0: ${err.message}` });
  }

  result = users.createUser({
    email: body.email, name: body.name, orgId: body.orgId || null, orgName: body.orgName,
    features: body.features, notes: body.notes,
  });
  if (result.error) return res.status(400).json({ error: result.error });
  // Emailed once they're added, so a failed email doesn't lose the user;
  // the link is shown either way.
  let warning = null;
  if (link && login.emailIt) {
    try {
      loginNote += `; ${await emailLink(req, Object.assign({}, result.user, { org: result.user.org.id }), link)}`;
    } catch (err) {
      warning = `They're added, but the email didn't go (${err.message}). Copy the link below and send it yourself.`;
      loginNote += '; the email failed';
    }
  }
  activity.log(req.user.email, 'Added user', result.user.email,
    [result.user.org.name ? `Organisation: ${result.user.org.name}` : '', loginNote].filter(Boolean).join('; '));
  res.status(201).json({ user: result.user, link, warning });
});

// The user's Auth0 login: whether it exists, is verified, and when it was last used.
router.get('/users/:id/login', async (req, res) => {
  const user = users.getUser(readDb(), req.params.id);
  if (!user) return res.status(404).json({ error: 'User not found.' });
  if (!auth0Admin.isConfigured()) return res.json({ configured: false });
  try {
    res.json(Object.assign({ configured: true }, auth0Admin.describe(await auth0Admin.findLogin(user.email))));
  } catch (err) {
    res.status(502).json({ error: `Auth0: ${err.message}` });
  }
});

// One action on a user's login: create, password, verify, link or email-link.
router.post('/users/:id/login', async (req, res) => {
  const user = users.getUser(readDb(), req.params.id);
  if (!user) return res.status(404).json({ error: 'User not found.' });
  if (!auth0Admin.isConfigured()) return res.status(400).json({ error: 'The admin panel isn\'t connected to Auth0 yet.' });
  const body = req.body || {};
  try {
    let login = await auth0Admin.findLogin(user.email);
    let link = null;
    let done;
    switch (body.action) {
      case 'create':
        if (login) return res.status(400).json({ error: 'They already have a login.' });
        login = await auth0Admin.createLogin({ email: user.email, name: user.name, password: body.password || null, verified: !!body.verified });
        done = body.password ? 'Login made with a password' : 'Login made';
        if (!body.password) link = await auth0Admin.passwordLink(login.user_id, loginLandingUrl(req));
        break;
      case 'password':
        if (!login) return res.status(400).json({ error: 'They don\'t have a login yet.' });
        if (!body.password) return res.status(400).json({ error: 'Enter a password.' });
        await auth0Admin.setPassword(login.user_id, body.password);
        done = 'Password set';
        break;
      case 'verify':
        if (!login) return res.status(400).json({ error: 'They don\'t have a login yet.' });
        await auth0Admin.markVerified(login.user_id);
        done = 'Email marked verified';
        break;
      case 'link':
        if (!login) return res.status(400).json({ error: 'They don\'t have a login yet.' });
        link = await auth0Admin.passwordLink(login.user_id, loginLandingUrl(req));
        done = 'Set-password link made';
        break;
      case 'email-link': {
        if (!login) return res.status(400).json({ error: 'They don\'t have a login yet.' });
        const emailed = mailer.isConfigured() ? await auth0Admin.passwordLink(login.user_id, loginLandingUrl(req)) : null;
        const note = await emailLink(req, user, emailed);
        done = note.charAt(0).toUpperCase() + note.slice(1);
        break;
      }
      default:
        return res.status(400).json({ error: 'Unknown action.' });
    }
    activity.log(req.user.email, done, user.email, '');
    const fresh = await auth0Admin.findLogin(user.email);
    res.json(Object.assign({ configured: true, link }, auth0Admin.describe(fresh)));
  } catch (err) {
    res.status(400).json({ error: `Auth0: ${err.message}` });
  }
});

router.patch('/users/:id', async (req, res) => {
  const body = req.body || {};
  const before = users.getUser(readDb(), req.params.id);
  // A new email moves their Auth0 login to it too, keeping whether it was verified.
  const newEmail = body.email !== undefined ? users.normaliseEmail(body.email) : null;
  if (before && newEmail && newEmail !== before.email && auth0Admin.isConfigured()) {
    const other = users.findUserByEmail(readDb(), newEmail);
    if (other) return res.status(400).json({ error: 'There\'s already a user with that email.' });
    try {
      const login = await auth0Admin.findLogin(before.email);
      if (login) await auth0Admin.changeEmail(login.user_id, newEmail, login.email_verified);
    } catch (err) {
      return res.status(400).json({ error: `Auth0: ${err.message}` });
    }
  }
  const result = users.updateUser(req.params.id, {
    email: body.email, name: body.name, notes: body.notes, disabled: body.disabled,
    orgName: body.orgName, features: body.features,
  }, req.user.email);
  if (result.error) return res.status(400).json({ error: result.error });
  if (result.changes.length) {
    activity.log(req.user.email, 'Changed user', (before && before.email) || result.user.email, result.changes.join(', '));
  }
  res.json({ user: result.user });
});

// Channels that are live or starting, across every organisation.
router.get('/live', (req, res) => {
  res.json({ channels: orgAdmin.liveNow() });
});

// A user's organisation's channels, for "Move channels" and "Delete user".
router.get('/users/:id/plan', (req, res) => {
  const plan = orgAdmin.deletePlan(req.params.id);
  if (!plan) return res.status(404).json({ error: 'User not found.' });
  res.json(plan);
});

router.post('/users/:id/move-channels', (req, res) => {
  const db = readDb();
  const user = users.getUser(db, req.params.id);
  const target = users.getUser(db, (req.body || {}).toUserId);
  if (!user) return res.status(404).json({ error: 'User not found.' });
  if (!target) return res.status(400).json({ error: 'Choose who to move them to.' });
  const ids = Array.isArray(req.body.channelIds) ? req.body.channelIds.filter((x) => typeof x === 'string') : null;
  if (ids && !ids.length) return res.status(400).json({ error: 'Choose at least one channel.' });
  const result = orgAdmin.moveChannels(user.org, target.org, ids);
  if (result.error) return res.status(400).json({ error: result.error });
  activity.log(req.user.email, 'Moved channels', user.email,
    `${result.moved.join(', ')} to ${target.email}${result.notes.length ? `; ${result.notes.join('; ')}` : ''}`);
  res.json(result);
});

router.get('/users/:id/stats.csv', (req, res) => {
  const user = users.getUser(readDb(), req.params.id);
  if (!user) return res.status(404).json({ error: 'User not found.' });
  const name = user.email.replace(/[^a-z0-9.@_-]/gi, '_');
  res.setHeader('Content-Type', 'text/csv');
  res.setHeader('Content-Disposition', `attachment; filename="stats-${name}.csv"`);
  res.send(stats.csvForOwner(user.org));
});

// body: { mode: 'move' | 'delete', toUserId, deleteLogin }
router.delete('/users/:id', async (req, res) => {
  const body = req.body || {};
  const result = orgAdmin.deleteUser(req.params.id, { mode: body.mode, toUserId: body.toUserId }, req.user.email);
  if (result.error) return res.status(400).json({ error: result.error });
  let loginNote = '';
  if (body.deleteLogin && auth0Admin.isConfigured()) {
    try {
      const login = await auth0Admin.findLogin(result.email);
      if (login) { await auth0Admin.deleteLogin(login.user_id); loginNote = '; Auth0 login deleted'; }
    } catch (err) {
      loginNote = `; couldn't delete their Auth0 login (${err.message})`;
    }
  }
  activity.log(req.user.email, 'Deleted user', result.email, result.summary + loginNote);
  res.json({ ok: true, summary: result.summary + loginNote });
});

// "View as": the admin's session becomes the user's, with a note of who's
// really there, until /api/view-as/stop (routes/auth.js) switches back.
router.post('/users/:id/view-as', (req, res) => {
  const target = users.getUser(readDb(), req.params.id);
  if (!target) return res.status(404).json({ error: 'User not found.' });
  if (target.disabled) return res.status(400).json({ error: 'Switch their account back on to view as them.' });
  if (target.id === req.user.id) return res.status(400).json({ error: 'That\'s you.' });
  req.session.viewAs = { adminUserId: req.user.id, adminAccount: req.session.account };
  req.session.userId = target.id;
  req.session.account = target.org;
  activity.log(req.user.email, 'Started viewing as', target.email, '');
  res.json({ redirect: '/dashboard' });
});

// Ends every sign-in a user has, on every device. They stay able to sign
// in again (unlike disabling them).
router.post('/users/:id/sign-out-everywhere', (req, res) => {
  const user = users.getUser(readDb(), req.params.id);
  if (!user) return res.status(404).json({ error: 'User not found.' });
  const ended = sharedStore().destroyForUser(user.id);
  activity.log(req.user.email, 'Signed out everywhere', user.email, `${ended} sign-in${ended === 1 ? '' : 's'} ended`);
  res.json({ ended, self: user.id === req.user.id });
});

router.get('/problems', (req, res) => {
  res.json({ problems: orgAdmin.problems() });
});

router.get('/health', (req, res) => {
  res.json(health.report());
});

router.get('/emails', (req, res) => {
  res.json({ entries: emailLog.list({ limit: Number(req.query.limit) || 200, search: req.query.search || '' }), configured: mailer.isConfigured() });
});

router.get('/announcement', (req, res) => {
  res.json({ announcement: announcement.get(), showing: !!announcement.current() });
});

router.put('/announcement', (req, res) => {
  const result = announcement.set(req.body || {});
  if (result.error) return res.status(400).json({ error: result.error });
  const a = result.announcement;
  activity.log(req.user.email, 'Set the announcement', '',
    [a.message.length > 80 ? `${a.message.slice(0, 80)}…` : a.message, a.until ? `until ${a.until}` : 'no end date', a.closable ? 'closable' : 'not closable'].join('; '));
  res.json({ announcement: a, showing: !!announcement.current() });
});

router.delete('/announcement', (req, res) => {
  if (announcement.clear()) activity.log(req.user.email, 'Removed the announcement', '', '');
  res.json({ announcement: null, showing: false });
});

router.get('/activity', (req, res) => {
  res.json({ entries: activity.list({ limit: Number(req.query.limit) || 200, search: req.query.search || '' }) });
});

// Sends a test email to whoever gets the problem alerts.
router.post('/test-email', async (req, res) => {
  const to = mailer.alertRecipients();
  if (!mailer.isConfigured()) return res.status(400).json({ error: 'Email isn\'t set up yet: add RESEND_API_KEY and EMAIL_FROM to .env.' });
  if (!to.length) return res.status(400).json({ error: 'Nobody to send alerts to: set ADMIN_ACCOUNT or ALERT_EMAIL in .env.' });
  try {
    await mailer.send({
      to,
      kind: 'test',
      subject: 'Test email from the RTMP Web Player',
      text: `This is a test from ${siteUrl(req)}. Problem alerts (a YouTube or Facebook output that didn't start, or needs reconnecting) will come to this address.`,
    });
    activity.log(req.user.email, 'Sent a test email', to.join(', '), '');
    res.json({ sentTo: to });
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

module.exports = router;
