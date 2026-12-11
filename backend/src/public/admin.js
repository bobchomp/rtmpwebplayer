// The admin panel (/admin): users and the activity log. Site admins only;
// the API (routes/admin.js) checks that on every request.
(function () {
  var FEATURE_LABELS = { youtube: 'YouTube', facebook: 'Facebook', publicLink: 'Public Link', signedTokens: 'Signed Tokens' };
  var state = { users: [], orgs: [], editing: null, auth0: false };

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
      state.auth0 = !!data.auth0;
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
  var loginAdd = document.getElementById('user-login-add');
  var loginEdit = document.getElementById('user-login-edit');
  var loginStatus = document.getElementById('user-login-status');
  var loginActions = document.getElementById('user-login-actions');
  var linkBox = document.getElementById('user-link');
  var linkValue = document.getElementById('user-link-value');
  var passwordInput = document.getElementById('user-password');
  var newPassRow = document.getElementById('user-newpass-row');
  var newPassInput = document.getElementById('user-newpass');

  function loginMode() {
    var checked = form.querySelector('input[name="login-mode"]:checked');
    return checked ? checked.value : 'link';
  }
  function syncLoginMode() {
    var link = loginMode() === 'link';
    document.getElementById('user-password-row').classList.toggle('hidden', link);
    document.getElementById('user-email-it-row').classList.toggle('hidden', !link);
    if (!link) passwordInput.focus();
  }
  form.querySelectorAll('input[name="login-mode"]').forEach(function (r) { r.addEventListener('change', syncLoginMode); });
  document.getElementById('user-password-show').addEventListener('click', function () {
    var show = passwordInput.type === 'password';
    passwordInput.type = show ? 'text' : 'password';
    this.textContent = show ? 'Hide' : 'Show';
  });

  function showLink(url) {
    linkValue.value = url;
    linkBox.classList.remove('hidden');
  }
  document.getElementById('user-link-copy').addEventListener('click', function () {
    var btn = this;
    linkValue.select();
    (navigator.clipboard ? navigator.clipboard.writeText(linkValue.value) : Promise.reject()).then(function () {
      btn.textContent = 'Copied!';
      setTimeout(function () { btn.textContent = 'Copy'; }, 1500);
    }).catch(function () { document.execCommand && document.execCommand('copy'); });
  });

  function showError(message) {
    f.error.textContent = message;
    f.error.classList.remove('hidden');
  }

  function actionButton(label, onClick, primary) {
    var b = el('button', primary ? '' : 'secondary', label);
    b.type = 'button';
    b.addEventListener('click', onClick);
    loginActions.appendChild(b);
    return b;
  }

  function loginAction(u, body) {
    f.error.classList.add('hidden');
    loginActions.querySelectorAll('button').forEach(function (b) { b.disabled = true; });
    return api('/api/admin/users/' + encodeURIComponent(u.id) + '/login', { method: 'POST', body: JSON.stringify(body) })
      .then(function (login) {
        renderLogin(u, login);
        if (login.link) showLink(login.link);
        return login;
      })
      .catch(function (err) { showError(err.message); loadLogin(u); });
  }

  function renderLogin(u, login) {
    loginActions.innerHTML = '';
    newPassRow.classList.add('hidden');
    if (!login.configured) {
      loginStatus.textContent = 'The admin panel isn\'t connected to Auth0 yet.';
      return;
    }
    if (!login.exists) {
      loginStatus.textContent = 'No login yet: they can\'t sign in until they have one.';
      actionButton('Make a login and a link', function () { loginAction(u, { action: 'create' }); }, true);
      return;
    }
    loginStatus.innerHTML = '';
    loginStatus.appendChild(document.createTextNode(login.emailVerified ? '' : 'Email not verified, so they can\'t sign in yet. '));
    if (login.emailVerified) loginStatus.appendChild(el('span', 'user-check', 'Email verified. '));
    loginStatus.appendChild(document.createTextNode(login.lastLogin ? 'Last signed in to Auth0 ' + when(login.lastLogin) + '.' : 'Never signed in.'));
    if (!login.emailVerified) actionButton('Mark email verified', function () { loginAction(u, { action: 'verify' }); }, true);
    actionButton('Make a set-password link', function () { loginAction(u, { action: 'link' }); });
    actionButton('Email them a link', function () {
      loginAction(u, { action: 'email-link' }).then(function (r) { if (r) loginStatus.appendChild(el('span', 'user-check', ' Email sent.')); });
    });
    actionButton('Set a password', function () {
      newPassRow.classList.remove('hidden');
      newPassInput.value = '';
      newPassInput.focus();
    });
  }

  function loadLogin(u) {
    loginStatus.textContent = 'Checking…';
    loginActions.innerHTML = '';
    return api('/api/admin/users/' + encodeURIComponent(u.id) + '/login')
      .then(function (login) { if (state.editing === u) renderLogin(u, login); })
      .catch(function (err) { loginStatus.textContent = err.message; });
  }

  document.getElementById('user-newpass-save').addEventListener('click', function () {
    if (!state.editing) return;
    loginAction(state.editing, { action: 'password', password: newPassInput.value }).then(function (r) {
      if (r) loginStatus.appendChild(el('span', 'user-check', ' Password saved.'));
    });
  });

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
    linkBox.classList.add('hidden');
    backdrop.classList.remove('hidden');
    f.email.focus();
  }
  function closeModal() {
    backdrop.classList.add('hidden');
    document.getElementById('user-cancel-btn').textContent = 'Cancel';
    linkBox.classList.add('hidden');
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
    document.getElementById('user-meta').classList.add('hidden');
    loginAdd.classList.toggle('hidden', !state.auth0);
    document.getElementById('user-no-auth0').classList.toggle('hidden', state.auth0);
    loginEdit.classList.add('hidden');
    passwordInput.type = 'password';
    document.getElementById('user-password-show').textContent = 'Show';
    syncLoginMode();
    form.querySelectorAll('input, select, textarea').forEach(function (i) { i.disabled = false; });
    f.save.classList.remove('hidden');
    setFeatures({ youtube: true, facebook: true, publicLink: true, signedTokens: false });
    syncOrgChoice();
    openModal();
  }

  function openUser(u) {
    state.editing = u;
    form.querySelectorAll('input, select, textarea').forEach(function (i) { i.disabled = false; });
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
    loginAdd.classList.add('hidden');
    document.getElementById('user-no-auth0').classList.add('hidden');
    loginEdit.classList.remove('hidden');
    f.save.classList.remove('hidden');
    loadLogin(u);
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
    } else {
      if (f.orgChoice.value) {
        body.orgId = f.orgChoice.value;
      } else {
        body.orgName = f.orgName.value;
        body.features = readFeatures();
      }
      if (state.auth0) {
        body.login = {
          mode: loginMode(),
          password: loginMode() === 'password' ? passwordInput.value : undefined,
          verified: document.getElementById('user-verified').checked,
          emailIt: loginMode() === 'link' && document.getElementById('user-email-it').checked,
        };
      }
    }
    f.save.disabled = true;
    api(editing ? '/api/admin/users/' + encodeURIComponent(editing.id) : '/api/admin/users', {
      method: editing ? 'PATCH' : 'POST',
      body: JSON.stringify(body),
    }).then(function (data) {
      // A new user with a link: keep the window open to show it.
      if (!editing && data.link) {
        state.editing = null;
        loadUsers();
        form.querySelectorAll('input, select, textarea').forEach(function (i) { if (i !== linkValue) i.disabled = true; });
        loginAdd.classList.add('hidden');
        f.save.classList.add('hidden');
        document.getElementById('user-cancel-btn').textContent = 'Done';
        showLink(data.link);
        return;
      }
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
