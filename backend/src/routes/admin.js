// The admin panel's API (/api/admin), for site admins only (ADMIN_ACCOUNT).
// See users.js for users and organisations, and activity.js for the log.

const express = require('express');
const { readDb } = require('../db');
const users = require('../users');
const activity = require('../activity');
const auth0Admin = require('../auth0Admin');
const { requireSiteAdmin } = require('../authMiddleware');

const router = express.Router();
router.use(requireSiteAdmin);
router.use((req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });

router.get('/users', (req, res) => {
  const db = readDb();
  const list = users.allUsers(db)
    .map((u) => users.describe(db, u))
    .sort((a, b) => (a.org.name || a.email).localeCompare(b.org.name || b.email));
  res.json({ users: list, orgs: users.listOrgs(db), features: users.FEATURES, auth0: auth0Admin.isConfigured() });
});

function loginLandingUrl(req) {
  return `${req.protocol}://${req.get('host')}/login`;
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
        if (login.emailIt) { await auth0Admin.emailPasswordLink(email); loginNote += '; Auth0 emailed them a link'; }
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
  activity.log(req.user.email, 'Added user', result.user.email,
    [result.user.org.name ? `Organisation: ${result.user.org.name}` : '', loginNote].filter(Boolean).join('; '));
  res.status(201).json({ user: result.user, link });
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
      case 'email-link':
        if (!login) return res.status(400).json({ error: 'They don\'t have a login yet.' });
        await auth0Admin.emailPasswordLink(user.email);
        done = 'Auth0 emailed them a set-password link';
        break;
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

router.get('/activity', (req, res) => {
  res.json({ entries: activity.list({ limit: Number(req.query.limit) || 200, search: req.query.search || '' }) });
});

module.exports = router;
