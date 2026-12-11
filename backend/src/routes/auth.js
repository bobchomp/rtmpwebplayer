const express = require('express');

const { readDb } = require('../db');
const users = require('../users');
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
  res.json({
    authenticated: true,
    email: user.email,
    name: user.name || '',
    orgName: (org && org.name) || '',
    isSiteAdmin: users.isSiteAdmin(user.email),
    features: users.orgFeatures(db, user.org),
  });
});

module.exports = router;
