// The admin panel's API (/api/admin), for site admins only (ADMIN_ACCOUNT).
// See users.js for users and organisations, and activity.js for the log.

const express = require('express');
const { readDb } = require('../db');
const users = require('../users');
const activity = require('../activity');
const { requireSiteAdmin } = require('../authMiddleware');

const router = express.Router();
router.use(requireSiteAdmin);
router.use((req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });

router.get('/users', (req, res) => {
  const db = readDb();
  const list = users.allUsers(db)
    .map((u) => users.describe(db, u))
    .sort((a, b) => (a.org.name || a.email).localeCompare(b.org.name || b.email));
  res.json({ users: list, orgs: users.listOrgs(db), features: users.FEATURES });
});

router.post('/users', (req, res) => {
  const body = req.body || {};
  const result = users.createUser({
    email: body.email, name: body.name, orgId: body.orgId || null, orgName: body.orgName,
    features: body.features, notes: body.notes,
  });
  if (result.error) return res.status(400).json({ error: result.error });
  activity.log(req.user.email, 'Added user', result.user.email,
    result.user.org.name ? `Organisation: ${result.user.org.name}` : '');
  res.status(201).json({ user: result.user });
});

router.patch('/users/:id', (req, res) => {
  const body = req.body || {};
  const before = users.getUser(readDb(), req.params.id);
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
