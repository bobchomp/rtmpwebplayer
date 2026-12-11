const { readDb } = require('./db');
const users = require('./users');

// A signed-in session holds the user's id and their organisation's key
// (`account`, what their channels and stats are stored under). Each request
// checks the user still exists and isn't disabled, so disabling someone in
// the admin panel signs them out straight away. Sessions from before the
// user list existed have no userId, so they're sent back through login once.
function signedInUser(req) {
  const s = req.session;
  if (!s || !s.isAdmin || !s.account || !s.userId) return null;
  const user = users.getUser(readDb(), s.userId);
  if (!user || user.disabled || user.org !== s.account) return null;
  return user;
}

function requireAuth(req, res, next) {
  if (signedInUser(req)) return next();
  if (req.session && req.session.userId) req.session.destroy(() => {});
  return res.status(401).json({ error: 'Unauthorized' });
}

// The admin panel: a signed-in user whose email is in ADMIN_ACCOUNT (checked
// on every request, so removing it from .env takes effect on the next deploy).
function requireSiteAdmin(req, res, next) {
  const user = signedInUser(req);
  if (!user) return res.status(401).json({ error: 'Unauthorized' });
  if (!users.isSiteAdmin(user.email)) return res.status(403).json({ error: 'Only site admins can do this.' });
  req.user = user;
  return next();
}

module.exports = { requireAuth, requireSiteAdmin, signedInUser };
