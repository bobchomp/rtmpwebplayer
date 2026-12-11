// The admin panel (/admin): users and the activity log. Site admins only;
// the API (routes/admin.js) checks that on every request.
(function () {
  var FEATURE_LABELS = { youtube: 'YouTube', facebook: 'Facebook', publicLink: 'Public Link', signedTokens: 'Signed Tokens' };
  var state = { users: [], orgs: [], editing: null };

  function api(url, opts) {
    opts = opts || {};
    opts.headers = Object.assign({ 'Content-Type': 'application/json' }, opts.headers || {});
    return fetch(url, opts).then(function (res) {
      if (res.status === 401) { window.location.href = '/login'; return new Promise(function () {}); }
      if (res.status === 403) { window.location.href = '/dashboard'; return new Promise(function () {}); }
      return res.json().catch(function () { return {}; }).then(function (body) {
        if (!res.ok) throw new Error(body.error || ('Request failed: ' + res.status));
        return body;
      });
    });
  }

  function el(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined) e.textContent = text;
    return e;
  }

  function when(iso) {
    if (!iso) return 'Never';
    var d = new Date(iso);
    return d.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' }) + ' ' +
      d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
  }

  // ---- Tabs ----
  function showTab() {
    var tab = window.location.hash === '#/activity' ? 'activity' : 'users';
    document.getElementById('users-tab').classList.toggle('hidden', tab !== 'users');
    document.getElementById('activity-tab').classList.toggle('hidden', tab !== 'activity');
    document.querySelectorAll('.admin-tab').forEach(function (a) { a.classList.toggle('active', a.dataset.tab === tab); });
    document.title = (tab === 'activity' ? 'Activity' : 'Users') + ' - Admin panel - RTMP Web Player';
    if (tab === 'activity') loadActivity(); else loadUsers();
  }
  window.addEventListener('hashchange', showTab);

  // ---- Users ----
  var usersBody = document.getElementById('users-body');
  var usersSearch = document.getElementById('users-search');

  function loadUsers() {
    return api('/api/admin/users').then(function (data) {
      state.users = data.users;
      state.orgs = data.orgs;
      renderUsers();
    });
  }

  function renderUsers() {
    var q = usersSearch.value.trim().toLowerCase();
    var list = state.users.filter(function (u) {
      return !q || (u.email + ' ' + u.name + ' ' + u.org.name).toLowerCase().indexOf(q) !== -1;
    });
    document.getElementById('users-count').textContent = state.users.length + (state.users.length === 1 ? ' user' : ' users');
    document.getElementById('users-empty').classList.toggle('hidden', list.length > 0);
    usersBody.innerHTML = '';
    list.forEach(function (u) {
      var tr = el('tr', 'admin-row' + (u.disabled ? ' is-disabled' : ''));
      tr.tabIndex = 0;
      var who = el('td');
      who.appendChild(el('b', '', u.name || u.email));
      if (u.name) who.appendChild(el('span', 'admin-sub', u.email));
      if (u.isSiteAdmin) who.appendChild(el('span', 'admin-pill', 'Site admin'));
      tr.appendChild(who);
      tr.appendChild(el('td', '', u.org.name || '—'));
      var feats = el('td');
      Object.keys(FEATURE_LABELS).forEach(function (f) {
        if (u.org.features[f]) feats.appendChild(el('span', 'admin-chip', FEATURE_LABELS[f]));
      });
      tr.appendChild(feats);
      var ch = el('td', '', String(u.channelCount));
      if (u.liveCount) ch.appendChild(el('span', 'admin-pill live', u.liveCount + ' live'));
      tr.appendChild(ch);
      tr.appendChild(el('td', 'admin-nowrap', when(u.lastSignInAt)));
      tr.appendChild(el('td', '', u.disabled ? 'Disabled' : 'Active'));
      tr.addEventListener('click', function () { openUser(u); });
      tr.addEventListener('keydown', function (e) { if (e.key === 'Enter') openUser(u); });
      usersBody.appendChild(tr);
    });
  }
  usersSearch.addEventListener('input', renderUsers);

  // ---- Add / edit ----
  var backdrop = document.getElementById('user-modal-backdrop');
  var form = document.getElementById('user-form');
  var f = {
    email: document.getElementById('user-email'),
    name: document.getElementById('user-name'),
    orgChoice: document.getElementById('user-org-choice'),
    orgName: document.getElementById('user-org-name'),
    notes: document.getElementById('user-notes'),
    enabled: document.getElementById('user-enabled'),
    error: document.getElementById('user-form-error'),
    save: document.getElementById('user-save-btn'),
  };
  var featureBoxes = Array.prototype.slice.call(form.querySelectorAll('[data-feature]'));

  function setFeatures(features) {
    featureBoxes.forEach(function (b) { b.checked = !!features[b.dataset.feature]; });
  }
  function readFeatures() {
    var out = {};
    featureBoxes.forEach(function (b) { out[b.dataset.feature] = b.checked; });
    return out;
  }

  function fillOrgChoice() {
    f.orgChoice.innerHTML = '';
    var o = el('option', '', 'A new organisation');
    o.value = '';
    f.orgChoice.appendChild(o);
    state.orgs.slice().sort(function (a, b) { return (a.name || a.id).localeCompare(b.name || b.id); }).forEach(function (org) {
      var opt = el('option', '', (org.name || 'Unnamed') + ' (join as a member)');
      opt.value = org.id;
      f.orgChoice.appendChild(opt);
    });
  }

  function syncOrgChoice() {
    var adding = !state.editing;
    var joining = adding && f.orgChoice.value;
    document.getElementById('user-org-name-label').classList.toggle('hidden', !!joining);
    featureBoxes.forEach(function (b) { b.disabled = !!joining; });
    document.getElementById('user-features-note').textContent = joining
      ? 'They share the organisation\'s channels and features.'
      : 'For the whole organisation.';
  }
  f.orgChoice.addEventListener('change', syncOrgChoice);

  function openModal() {
    f.error.classList.add('hidden');
    backdrop.classList.remove('hidden');
    f.email.focus();
  }
  function closeModal() {
    backdrop.classList.add('hidden');
    state.editing = null;
  }

  function openAdd() {
    state.editing = null;
    document.getElementById('user-modal-title').textContent = 'Add user';
    f.save.textContent = 'Add user';
    form.reset();
    fillOrgChoice();
    document.getElementById('user-org-choice-label').classList.remove('hidden');
    document.getElementById('user-enabled-row').classList.add('hidden');
    document.getElementById('user-add-note').classList.remove('hidden');
    document.getElementById('user-meta').classList.add('hidden');
    setFeatures({ youtube: true, facebook: true, publicLink: true, signedTokens: false });
    syncOrgChoice();
    openModal();
  }

  function openUser(u) {
    state.editing = u;
    document.getElementById('user-modal-title').textContent = u.name || u.email;
    f.save.textContent = 'Save';
    f.email.value = u.email;
    f.name.value = u.name;
    f.orgName.value = u.org.name;
    f.notes.value = u.notes;
    f.enabled.checked = !u.disabled;
    f.enabled.disabled = u.isSiteAdmin;
    document.getElementById('user-enabled-hint').textContent = u.isSiteAdmin
      ? 'Site admins can\'t be switched off here; remove them from ADMIN_ACCOUNT instead.'
      : 'Switch off to block sign-in. Their channels and data are kept.';
    setFeatures(u.org.features);
    document.getElementById('user-org-choice-label').classList.add('hidden');
    document.getElementById('user-enabled-row').classList.remove('hidden');
    document.getElementById('user-add-note').classList.add('hidden');
    var meta = document.getElementById('user-meta');
    meta.textContent = 'Added ' + when(u.createdAt) + '. Last signed in: ' + when(u.lastSignInAt) + '. ' +
      u.channelCount + (u.channelCount === 1 ? ' channel.' : ' channels.');
    meta.classList.remove('hidden');
    syncOrgChoice();
    openModal();
  }

  document.getElementById('add-user-btn').addEventListener('click', openAdd);
  document.getElementById('user-cancel-btn').addEventListener('click', closeModal);
  backdrop.addEventListener('click', function (e) { if (e.target === backdrop) closeModal(); });
  document.addEventListener('keydown', function (e) { if (e.key === 'Escape' && !backdrop.classList.contains('hidden')) closeModal(); });

  form.addEventListener('submit', function (e) {
    e.preventDefault();
    var editing = state.editing;
    var body = {
      email: f.email.value,
      name: f.name.value,
      notes: f.notes.value,
    };
    if (editing) {
      body.orgName = f.orgName.value;
      body.features = readFeatures();
      if (!editing.isSiteAdmin) body.disabled = !f.enabled.checked;
    } else if (f.orgChoice.value) {
      body.orgId = f.orgChoice.value;
    } else {
      body.orgName = f.orgName.value;
      body.features = readFeatures();
    }
    f.save.disabled = true;
    api(editing ? '/api/admin/users/' + encodeURIComponent(editing.id) : '/api/admin/users', {
      method: editing ? 'PATCH' : 'POST',
      body: JSON.stringify(body),
    }).then(function () {
      closeModal();
      return loadUsers();
    }).catch(function (err) {
      f.error.textContent = err.message;
      f.error.classList.remove('hidden');
    }).then(function () { f.save.disabled = false; });
  });

  // ---- Activity ----
  var activityBody = document.getElementById('activity-body');
  var activitySearch = document.getElementById('activity-search');
  var activityTimer = null;

  function loadActivity() {
    return api('/api/admin/activity?limit=500&search=' + encodeURIComponent(activitySearch.value.trim())).then(function (data) {
      activityBody.innerHTML = '';
      document.getElementById('activity-empty').classList.toggle('hidden', data.entries.length > 0);
      data.entries.forEach(function (e) {
        var tr = el('tr', /refused/i.test(e.action) ? 'is-warning' : '');
        tr.appendChild(el('td', 'admin-nowrap', when(e.at)));
        tr.appendChild(el('td', '', e.actor));
        tr.appendChild(el('td', '', e.action));
        tr.appendChild(el('td', '', e.target === e.actor ? '' : e.target));
        tr.appendChild(el('td', 'admin-sub-cell', e.detail));
        activityBody.appendChild(tr);
      });
    });
  }
  activitySearch.addEventListener('input', function () {
    clearTimeout(activityTimer);
    activityTimer = setTimeout(loadActivity, 250);
  });

  // ---- Start ----
  api('/api/me').then(function (me) {
    if (!me.authenticated) { window.location.href = '/login'; return; }
    if (!me.isSiteAdmin) { window.location.href = '/dashboard'; return; }
    document.getElementById('admin-view').classList.remove('hidden');
    showTab();
  });
})();
