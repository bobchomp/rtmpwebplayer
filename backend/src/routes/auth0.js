const express = require('express');
const crypto = require('crypto');

const auth0 = require('../auth0');
const { readDb } = require('../db');
const users = require('../users');
const activity = require('../activity');

const router = express.Router();

function isConfigured() {
  return !!(
    process.env.AUTH0_DOMAIN &&
    process.env.AUTH0_CLIENT_ID &&
    process.env.AUTH0_CLIENT_SECRET &&
    process.env.AUTH0_CALLBACK_URL
  );
}

router.get('/login', (req, res) => {
  if (!isConfigured()) {
    return res.status(500).send(
      'Auth0 login is not fully configured (AUTH0_DOMAIN / AUTH0_CLIENT_ID / ' +
      'AUTH0_CLIENT_SECRET / AUTH0_CALLBACK_URL) - see README.'
    );
  }

  const state = crypto.randomBytes(16).toString('hex');
  // Stashed in the session (rather than trusted from the query string on the
  // way back) so the callback can tell a real Auth0 redirect apart from
  // someone just hitting /auth/callback directly with a guessed state.
  req.session.auth0State = state;
  // Anyone can open this URL, so a not-yet-logged-in session only needs to
  // outlive the trip to Auth0 and back - callback's regenerate() gives a
  // real login the full lifetime.
  if (!req.session.isAdmin) req.session.cookie.maxAge = 10 * 60 * 1000;
  res.redirect(auth0.getAuthUrl(state));
});

router.get('/callback', async (req, res) => {
  const { code, state, error, error_description: errorDescription } = req.query;
  const expectedState = req.session.auth0State;
  delete req.session.auth0State;

  if (error) {
    return res.redirect('/login?error=' + encodeURIComponent(errorDescription || error));
  }
  if (!state || state !== expectedState) {
    return res.redirect('/login?error=' + encodeURIComponent('That sign-in link has expired. Please try again.'));
  }
  if (!code) {
    return res.redirect('/login?error=' + encodeURIComponent('Sign-in didn\'t finish. Please try again.'));
  }

  try {
    const tokens = await auth0.exchangeCodeForTokens(code);
    const userInfo = await auth0.getUserInfo(tokens.access_token);

    // Who may sign in is the user list in the admin panel (see users.js),
    // plus the site admins in ADMIN_ACCOUNT, who get an account the first
    // time they sign in.
    const gotEmail = users.normaliseEmail(userInfo.email);
    const refuse = (reason, message) => {
      activity.log(gotEmail, 'Sign-in refused', gotEmail, reason);
      res.redirect('/login?error=' + encodeURIComponent(message));
    };

    // email_verified matters here specifically because Auth0's own
    // email/password connection lets someone sign up claiming any email
    // address before proving they control it - without this check, an
    // attacker could self-register with a user's address and log straight in.
    if (!gotEmail) return refuse('No email', 'That account doesn\'t have access to this dashboard.');
    if (!userInfo.email_verified) {
      // Only someone already on the user list is told why.
      return users.findUserByEmail(readDb(), gotEmail)
        ? refuse('Email not verified', 'Your email address hasn\'t been verified yet. Use the link you were sent, or ask the site\'s admin to verify it.')
        : refuse('Email not verified', 'That account doesn\'t have access to this dashboard.');
    }
    const siteAdmin = users.isSiteAdmin(gotEmail);
    let user = users.findUserByEmail(readDb(), gotEmail);
    if (!user && siteAdmin) user = users.ensureAdminUser(gotEmail);
    if (!user) return refuse('No account', 'That account doesn\'t have access to this dashboard.');
    if (user.disabled) return refuse('Account disabled', 'This account has been disabled. Contact the site\'s admin if you think that\'s wrong.');

    req.session.regenerate((err) => {
      if (err) return res.redirect('/login?error=' + encodeURIComponent('Sign-in failed. Please try again.'));
      req.session.isAdmin = true;
      req.session.userId = user.id;
      req.session.account = user.org;
      users.recordSignIn(user.id);
      activity.log(gotEmail, 'Signed in', gotEmail, siteAdmin ? 'Site admin' : '');
      // Site admins start in the admin panel.
      res.redirect(siteAdmin ? '/admin' : '/dashboard');
    });
  } catch (err) {
    res.redirect('/login?error=' + encodeURIComponent('Sign-in failed. Please try again.'));
  }
});

// Where the browser lands after Auth0's own logout completes. Defaults to
// the public homepage (the normal dashboard logout button) - but the
// login page's "Log out and try again" retry (see login.js) needs to land
// back on /login instead, so it can auto-redirect straight into a fresh
// Auth0 login rather than dumping someone mid-retry onto the public site.
// Validated against a fixed allowlist rather than trusted as a raw path,
// since it ends up in a redirect URL.
const LOGOUT_DESTINATIONS = { login: '/login' };

router.get('/logout', (req, res) => {
  const path = LOGOUT_DESTINATIONS[req.query.to] || '/';
  const returnTo = `${req.protocol}://${req.get('host')}${path}`;
  req.session.destroy(() => {
    if (!isConfigured()) return res.redirect('/login');
    res.redirect(auth0.getLogoutUrl(returnTo));
  });
});

module.exports = router;
