const express = require('express');

const { readDb } = require('../db');
const announcement = require('../announcement');
const users = require('../users');
const activity = require('../activity');
const { signedInUser } = require('../authMiddleware');

const router = express.Router();

// Login/logout themselves live in routes/auth0.js (the Auth0 redirect
// flow) - this just answers "is the current session authenticated", used
// by both the dashboard (to gate the app) and login.js (to skip the login
// screen if a session already exists).
router.get('/me', (req, res) => {
  const user = signedInUser(req);
  if (!user) return res.json({ authenticated: false, email: null });
  const db = readDb();
  const org = users.getOrg(db, user.org);
  const viewAs = req.session.viewAs ? users.getUser(db, req.session.viewAs.adminUserId) : null;
  res.json({
    authenticated: true,
    // While a site admin views as this user (routes/admin.js).
    viewedBy: viewAs ? viewAs.email : null,
    email: user.email,
    name: user.name || '',
    orgName: (org && org.name) || '',
    isSiteAdmin: users.isSiteAdmin(user.email),
    features: users.orgFeatures(db, user.org),
    // The site admins' message for every dashboard (announcement.js).
    announcement: announcement.current(),
  });
});

// Ends "view as": back to the admin's own session and the admin panel.
router.post('/view-as/stop', (req, res) => {
  const v = req.session && req.session.viewAs;
  if (!v) return res.json({ redirect: '/dashboard' });
  const db = readDb();
  const admin = users.getUser(db, v.adminUserId);
  const viewed = users.getUser(db, req.session.userId);
  delete req.session.viewAs;
  if (!admin || admin.disabled || !users.isSiteAdmin(admin.email)) {
    return req.session.destroy(() => res.json({ redirect: '/login' }));
  }
  req.session.userId = admin.id;
  req.session.account = admin.org;
  activity.log(admin.email, 'Stopped viewing as', viewed ? viewed.email : '', '');
  res.json({ redirect: '/admin' });
});

module.exports = router;
