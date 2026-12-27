// The admin panel (/admin): users, problems, server health, emails sent,
// the announcement and the activity log. Site admins only;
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
  var TABS = { users: 'Users', server: 'Server', emails: 'Emails', announcement: 'Announcement', activity: 'Activity' };
  function currentTab() {
    var t = window.location.hash.replace(/^#\//, '');
    return TABS[t] ? t : 'users';
  }
  function showTab() {
    var tab = currentTab();
    Object.keys(TABS).forEach(function (t) {
      document.getElementById(t + '-tab').classList.toggle('hidden', t !== tab);
    });
    document.querySelectorAll('.admin-tab').forEach(function (a) { a.classList.toggle('active', a.dataset.tab === tab); });
    document.title = TABS[tab] + ' · Admin panel · RTMP Web Player';
    if (tab === 'users') { loadUsers(); loadLive(); loadProblems(); }
    else if (tab === 'activity') { loadActivity(); loadUsers(); }
    else if (tab === 'server') loadHealth();
    else if (tab === 'emails') loadEmails();
    else if (tab === 'announcement') loadAnnouncement();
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
      state.mail = !!data.mail;
      document.getElementById('user-email-it-label').textContent = state.mail
        ? 'Also email it to them'
        : 'Also have Auth0 email it to them (can land in spam)';
      document.getElementById('test-email-btn').classList.toggle('hidden', !state.mail);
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

  // emailed: the link was also emailed to them, so copying it is optional.
  function showLink(url, emailed) {
    linkValue.value = url;
    var text = document.getElementById('user-link-text');
    text.innerHTML = emailed
      ? '<b>Emailed to them.</b> The link works for 7 days; you can also copy it here.'
      : '<b>Send them this link</b> to choose their password. It works for 7 days.';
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
    document.getElementById('user-tools').classList.add('hidden');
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
    var self = u.isSiteAdmin;
    document.getElementById('user-tools').classList.remove('hidden');
    document.getElementById('user-view-as-btn').classList.toggle('hidden', self);
    document.getElementById('user-delete-btn').classList.toggle('hidden', self);
    var signOutBtn = document.getElementById('user-signout-btn');
    signOutBtn.textContent = 'Sign out everywhere' + (u.signIns ? ' (' + u.signIns + ')' : '');
    signOutBtn.disabled = !u.signIns;
    signOutBtn.title = u.signIns
      ? 'Signed in on ' + u.signIns + (u.signIns === 1 ? ' device or browser.' : ' devices or browsers.')
      : 'Not signed in anywhere.';
    document.getElementById('user-stats-btn').href = '/api/admin/users/' + encodeURIComponent(u.id) + '/stats.csv';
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
  document.addEventListener('keydown', function (e) {
    if (e.key !== 'Escape') return;
    if (!document.getElementById('action-backdrop').classList.contains('hidden')) { document.getElementById('action-backdrop').classList.add('hidden'); return; }
    if (!backdrop.classList.contains('hidden')) closeModal();
  });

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
        showLink(data.link, !!(body.login && body.login.emailIt) && !data.warning);
        if (data.warning) {
          f.error.textContent = data.warning;
          f.error.classList.remove('hidden');
        }
        return;
      }
      closeModal();
      return loadUsers();
    }).catch(function (err) {
      f.error.textContent = err.message;
      f.error.classList.remove('hidden');
    }).then(function () { f.save.disabled = false; });
  });

  // ---- Live now ----
  function loadLive() {
    return api('/api/admin/live').then(function (data) {
      var list = document.getElementById('live-list');
      list.innerHTML = '';
      document.getElementById('live-count').textContent = data.channels.length ? '' : 'Nothing live right now';
      data.channels.forEach(function (c) {
        var row = el('div', 'admin-live-row');
        row.appendChild(el('span', 'admin-pill ' + (c.status === 'live' ? 'live' : ''), c.status === 'live' ? 'Live' : 'Starting'));
        var info = el('div', 'admin-live-info');
        info.appendChild(el('b', '', c.name));
        info.appendChild(el('span', 'admin-sub', [c.organisation || (c.users[0] && c.users[0].email) || '', c.title, c.since ? 'since ' + when(c.since) : ''].filter(Boolean).join(' \u00b7 ')));
        row.appendChild(info);
        row.appendChild(el('span', 'admin-live-stat', c.watching + ' watching on the website or Public Link'));
        if (c.listening != null) row.appendChild(el('span', 'admin-live-stat', c.listening + ' listening on the audio player'));
        row.appendChild(el('span', 'admin-live-stat', c.outputsOn + ' output' + (c.outputsOn === 1 ? '' : 's') + ' on'));
        if (c.users[0]) {
          var b = el('button', 'secondary', 'View as');
          b.type = 'button';
          b.addEventListener('click', function () { viewAs(c.users[0].id); });
          row.appendChild(b);
        }
        list.appendChild(row);
      });
    });
  }
  setInterval(function () {
    if (currentTab() === 'users') { loadLive(); loadProblems(); }
  }, 15000);

  // ---- Problems: outputs whose last attempt failed (orgAdmin.problems) ----
  function loadProblems() {
    return api('/api/admin/problems').then(function (data) {
      var list = document.getElementById('problems-list');
      list.innerHTML = '';
      document.getElementById('problems-panel').classList.toggle('hidden', !data.problems.length);
      data.problems.forEach(function (p) {
        var row = el('div', 'admin-live-row');
        row.appendChild(el('span', 'admin-pill warn', p.reconnect ? 'Reconnect' : 'Failed'));
        var info = el('div', 'admin-live-info');
        info.appendChild(el('b', '', p.channelName + ' \u00b7 ' + p.platform));
        info.appendChild(el('span', 'admin-sub', [p.organisation || (p.users[0] && p.users[0].email) || '', p.at ? when(p.at) : ''].filter(Boolean).join(' \u00b7 ')));
        info.appendChild(el('span', 'admin-sub problem-message', p.message));
        row.appendChild(info);
        if (p.users[0]) {
          var b = el('button', 'secondary', 'View as');
          b.type = 'button';
          b.addEventListener('click', function () { viewAs(p.users[0].id); });
          row.appendChild(b);
        }
        list.appendChild(row);
      });
    });
  }

  function viewAs(id) {
    api('/api/admin/users/' + encodeURIComponent(id) + '/view-as', { method: 'POST' })
      .then(function (r) { window.location.href = r.redirect; })
      .catch(function (err) { showError(err.message); });
  }

  // ---- Move channels / delete user (a second window over the user's) ----
  var actionBackdrop = document.getElementById('action-backdrop');
  var actionForm = document.getElementById('action-form');
  var actionBody = document.getElementById('action-body');
  var actionError = document.getElementById('action-error');
  var actionOk = document.getElementById('action-ok-btn');
  var actionSubmit = null;

  function openAction(title, okText, danger, build, submit) {
    document.getElementById('action-title').textContent = title;
    actionOk.textContent = okText;
    actionOk.classList.toggle('destructive', !!danger);
    actionError.classList.add('hidden');
    actionBody.innerHTML = '';
    build(actionBody);
    actionSubmit = submit;
    actionBackdrop.classList.remove('hidden');
  }
  function closeAction() { actionBackdrop.classList.add('hidden'); actionSubmit = null; }
  document.getElementById('action-cancel-btn').addEventListener('click', closeAction);
  actionBackdrop.addEventListener('click', function (e) { if (e.target === actionBackdrop) closeAction(); });
  actionForm.addEventListener('submit', function (e) {
    e.preventDefault();
    if (!actionSubmit) return;
    actionOk.disabled = true;
    actionError.classList.add('hidden');
    Promise.resolve(actionSubmit()).catch(function (err) {
      actionError.textContent = err.message;
      actionError.classList.remove('hidden');
    }).then(function () { actionOk.disabled = false; });
  });

  function userPicker(excludeOrg, id) {
    var label = el('label', '', 'Move them to');
    var select = el('select');
    select.id = id;
    state.users.filter(function (u) { return u.org.id !== excludeOrg; }).forEach(function (u) {
      var o = el('option', '', (u.name || u.email) + (u.org.name ? ' (' + u.org.name + ')' : '') + (u.name ? ' \u2013 ' + u.email : ''));
      o.value = u.id;
      select.appendChild(o);
    });
    label.appendChild(select);
    return label;
  }

  function openMove(u) {
    api('/api/admin/users/' + encodeURIComponent(u.id) + '/plan').then(function (plan) {
      if (!plan.channels.length) { showError((u.name || u.email) + ' has no channels to move.'); return; }
      openAction('Move ' + (u.name || u.email) + '\'s channels', 'Move channels', false, function (body) {
        body.appendChild(el('p', 'hint', 'Each channel moves with its settings, outputs, YouTube and Facebook connections, images, stream key and Stats history. The stream key stays the same, so the encoder keeps working.'));
        var list = el('div', 'action-list');
        plan.channels.forEach(function (c) {
          var row = el('label', 'user-radio');
          var box = el('input');
          box.type = 'checkbox'; box.checked = !c.busy; box.disabled = c.busy; box.value = c.id; box.className = 'move-channel';
          row.appendChild(box);
          row.appendChild(el('span', '', c.name + (c.busy ? ' (live or starting: move it once it has finished)' : '')));
          list.appendChild(row);
        });
        body.appendChild(list);
        body.appendChild(userPicker(u.org.id, 'move-to'));
      }, function () {
        var ids = Array.prototype.slice.call(actionBody.querySelectorAll('.move-channel:checked')).map(function (b) { return b.value; });
        return api('/api/admin/users/' + encodeURIComponent(u.id) + '/move-channels', {
          method: 'POST', body: JSON.stringify({ toUserId: document.getElementById('move-to').value, channelIds: ids }),
        }).then(function (r) {
          closeAction();
          closeModal();
          loadUsers();
          loadLive();
          showNotice('Moved ' + r.moved.join(', ') + '.' + (r.notes.length ? ' Note: ' + r.notes.join('; ') + '.' : ''));
        });
      });
      if (!state.users.some(function (x) { return x.org.id !== u.org.id; })) {
        actionError.textContent = 'There\'s nobody to move them to yet. Add the new owner first.';
        actionError.classList.remove('hidden');
        actionOk.disabled = true;
      } else {
        actionOk.disabled = false;
      }
    }).catch(function (err) { showError(err.message); });
  }

  function openDelete(u) {
    api('/api/admin/users/' + encodeURIComponent(u.id) + '/plan').then(function (plan) {
      var who = u.name || u.email;
      openAction('Delete ' + who + '?', 'Delete user', true, function (body) {
        if (plan.sharesOrganisation) {
          body.appendChild(el('p', '', 'They\'ll be removed from their organisation. Its ' + plan.channels.length + ' channel' + (plan.channels.length === 1 ? '' : 's') + ' and stats stay with ' + plan.otherMembers.join(', ') + '.'));
        } else {
          body.appendChild(el('p', '', 'They have ' + plan.channels.length + ' channel' + (plan.channels.length === 1 ? '' : 's') + (plan.channels.length ? ': ' + plan.channels.map(function (c) { return c.name; }).join(', ') : '') + '.'));
          var dl = el('a', 'secondary button-link', 'Download their stats first');
          dl.href = '/api/admin/users/' + encodeURIComponent(u.id) + '/stats.csv';
          dl.setAttribute('download', '');
          body.appendChild(dl);
          var options = el('div', 'action-list');
          var canMove = plan.channels.length && state.users.some(function (x) { return x.org.id !== u.org.id; });
          [['move', 'Move their channels to another user, then delete them', !canMove], ['delete', 'Delete everything: channels, stats and connections. This can\'t be undone.', false]].forEach(function (o, i) {
            var row = el('label', 'user-radio');
            var r = el('input');
            r.type = 'radio'; r.name = 'delete-mode'; r.value = o[0]; r.disabled = o[2];
            r.checked = canMove ? i === 0 : i === 1;
            row.appendChild(r);
            row.appendChild(el('span', '', o[1]));
            options.appendChild(row);
          });
          body.appendChild(options);
          if (canMove) body.appendChild(userPicker(u.org.id, 'delete-move-to'));
        }
        if (state.auth0) {
          var row = el('label', 'user-radio');
          var box = el('input');
          box.type = 'checkbox'; box.id = 'delete-login';
          row.appendChild(box);
          row.appendChild(el('span', '', 'Also delete their Auth0 login. Dev and the live site share Auth0, so they couldn\'t sign in to either.'));
          body.appendChild(row);
        }
      }, function () {
        var modeInput = actionBody.querySelector('input[name="delete-mode"]:checked');
        var moveTo = document.getElementById('delete-move-to');
        var loginBox = document.getElementById('delete-login');
        return api('/api/admin/users/' + encodeURIComponent(u.id), {
          method: 'DELETE',
          body: JSON.stringify({ mode: modeInput ? modeInput.value : 'delete', toUserId: moveTo ? moveTo.value : null, deleteLogin: !!(loginBox && loginBox.checked) }),
        }).then(function (r) {
          closeAction();
          closeModal();
          loadUsers();
          loadLive();
          showNotice(who + ' deleted. ' + r.summary + '.');
        });
      });
    }).catch(function (err) { showError(err.message); });
  }

  function showNotice(text) {
    var n = document.getElementById('admin-notice');
    if (!n) {
      n = el('p', 'admin-notice');
      n.id = 'admin-notice';
      n.setAttribute('role', 'status');
      document.getElementById('users-tab').prepend(n);
    }
    n.textContent = text;
    clearTimeout(n.timer);
    n.timer = setTimeout(function () { n.remove(); }, 12000);
  }

  document.getElementById('user-view-as-btn').addEventListener('click', function () { if (state.editing) viewAs(state.editing.id); });
  document.getElementById('user-move-btn').addEventListener('click', function () { if (state.editing) openMove(state.editing); });
  document.getElementById('user-delete-btn').addEventListener('click', function () { if (state.editing) openDelete(state.editing); });

  // ---- Activity ----
  var activityBody = document.getElementById('activity-body');
  var activitySearch = document.getElementById('activity-search');
  var activityTimer = null;

  document.getElementById('test-email-btn').addEventListener('click', function () {
    var btn = this;
    btn.disabled = true;
    api('/api/admin/test-email', { method: 'POST' })
      .then(function (data) { btn.textContent = 'Sent to ' + data.sentTo.join(', '); loadActivity(); })
      .catch(function (err) { btn.textContent = 'Not sent: ' + err.message; })
      .then(function () { setTimeout(function () { btn.textContent = 'Send a test email'; btn.disabled = false; }, 6000); });
  });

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

  // ---- Sign out everywhere ----
  document.getElementById('user-signout-btn').addEventListener('click', function () {
    var u = state.editing;
    if (!u) return;
    var who = u.name || u.email;
    openAction('Sign ' + who + ' out everywhere?', 'Sign out everywhere', true, function (body) {
      body.appendChild(el('p', '', 'This ends their sign-in on every device and browser (' + u.signIns +
        ' right now). They can sign in again straight away, unless you also switch them off.'));
      if (u.email === state.myEmail) body.appendChild(el('p', 'hint', 'That includes this browser, so you\'ll be signed out too.'));
    }, function () {
      return api('/api/admin/users/' + encodeURIComponent(u.id) + '/sign-out-everywhere', { method: 'POST' }).then(function (r) {
        if (r.self) { window.location.href = '/login'; return; }
        closeAction();
        u.signIns = 0;
        var b = document.getElementById('user-signout-btn');
        b.textContent = 'Signed out (' + r.ended + ')';
        b.disabled = true;
        loadUsers();
      });
    });
  });

  // ---- Server ----
  function bytes(n) {
    if (n == null) return '?';
    if (n >= 1e9) return (n / 1e9).toFixed(1) + ' GB';
    if (n >= 1e6) return Math.round(n / 1e6) + ' MB';
    return Math.max(1, Math.round(n / 1e3)) + ' KB';
  }
  function duration(ms) {
    var m = Math.floor(ms / 60000), d = Math.floor(m / 1440), h = Math.floor((m % 1440) / 60);
    if (d) return d + (d === 1 ? ' day ' : ' days ') + h + (h === 1 ? ' hour' : ' hours');
    if (h) return h + (h === 1 ? ' hour ' : ' hours ') + (m % 60) + ' min';
    return (m % 60) + ' min';
  }
  function healthCard(grid, title, value, detail, status) {
    var card = el('div', 'health-card' + (status ? ' is-' + status : ''));
    card.appendChild(el('span', 'health-title', title));
    card.appendChild(el('b', 'health-value', value));
    if (detail) card.appendChild(el('span', 'health-detail', detail));
    grid.appendChild(card);
    return card;
  }
  function loadHealth() {
    return api('/api/admin/health').then(function (h) {
      var grid = document.getElementById('health-grid');
      grid.innerHTML = '';
      var d = h.disk;
      if (d) {
        var card = healthCard(grid, 'Disk space', bytes(d.free) + ' free (' + d.freePct + '%)',
          'of ' + bytes(d.total) + '. Saved data ' + bytes(h.dataBytes) + ', uploaded images ' + bytes(h.uploadsBytes) + '.',
          d.low ? 'bad' : (d.freePct < 20 ? 'warn' : 'ok'));
        var bar = el('span', 'health-bar');
        var fill = el('span', 'health-bar-fill');
        fill.style.width = Math.min(100, Math.max(0, 100 - d.freePct)) + '%';
        bar.appendChild(fill);
        card.insertBefore(bar, card.querySelector('.health-detail'));
      } else {
        healthCard(grid, 'Disk space', 'Couldn\'t check', '', 'warn');
      }
      var v = h.version;
      healthCard(grid, 'Deployed version', v ? v.commit : 'Not recorded',
        v ? [v.subject, v.date ? 'committed ' + when(v.date) : '', v.deployedAt ? 'deployed ' + when(v.deployedAt) : ''].filter(Boolean).join(' \u00b7 ')
          : 'deploy.sh records this from the next deploy.', v ? '' : 'warn');
      healthCard(grid, 'Running for', duration(Date.now() - Date.parse(h.startedAt)), 'Since ' + when(h.startedAt) + '. Node ' + h.node + '.');
      healthCard(grid, 'Memory', bytes(h.memory.free) + ' free', 'of ' + bytes(h.memory.total) + ' on the server.',
        h.memory.free / h.memory.total < 0.1 ? 'warn' : '');
      healthCard(grid, 'Email', h.email.configured ? 'Connected' : 'Not set up',
        h.email.configured ? 'Sends from ' + h.email.from + '. Alerts go to ' + h.email.alertsTo + (h.email.alertsTo === 1 ? ' address.' : ' addresses.')
          : 'RESEND_API_KEY and EMAIL_FROM aren\'t set, so no invites or alerts are sent.',
        h.email.configured ? 'ok' : 'warn');
      healthCard(grid, 'Auth0', h.auth0.login && h.auth0.management ? 'Connected' : (h.auth0.login ? 'Sign-in only' : 'Not set up'),
        h.auth0.management ? 'Sign-in and user management (logins, invites) both set up.'
          : 'The Management API app isn\'t set up, so the admin panel can\'t make logins.',
        h.auth0.login && h.auth0.management ? 'ok' : 'warn');
      document.getElementById('server-checked').textContent = 'Checked ' + new Date().toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
    });
  }
  document.getElementById('server-refresh-btn').addEventListener('click', loadHealth);

  // ---- Emails sent ----
  var EMAIL_KINDS = { invite: 'Set-password link', alert: 'Problem alert', test: 'Test email' };
  var emailsBody = document.getElementById('emails-body');
  var emailsSearch = document.getElementById('emails-search');
  var emailsTimer = null;
  function loadEmails() {
    return api('/api/admin/emails?limit=500&search=' + encodeURIComponent(emailsSearch.value.trim())).then(function (data) {
      document.getElementById('emails-not-configured').classList.toggle('hidden', data.configured);
      document.getElementById('emails-empty').classList.toggle('hidden', data.entries.length > 0);
      emailsBody.innerHTML = '';
      data.entries.forEach(function (e) {
        var tr = el('tr', e.ok ? '' : 'is-warning');
        tr.appendChild(el('td', 'admin-nowrap', when(e.at)));
        tr.appendChild(el('td', '', e.to));
        tr.appendChild(el('td', '', e.subject));
        tr.appendChild(el('td', 'admin-nowrap', EMAIL_KINDS[e.kind] || 'Other'));
        tr.appendChild(el('td', 'admin-sub-cell', e.ok ? 'Sent' : 'Not sent: ' + e.error));
        emailsBody.appendChild(tr);
      });
    });
  }
  emailsSearch.addEventListener('input', function () {
    clearTimeout(emailsTimer);
    emailsTimer = setTimeout(loadEmails, 250);
  });

  // ---- Announcement ----
  var annMessage = document.getElementById('announcement-message');
  var annUntil = document.getElementById('announcement-until');
  var annClosable = document.getElementById('announcement-closable');
  var annError = document.getElementById('announcement-error');
  var annRemove = document.getElementById('announcement-remove-btn');
  function showAnnouncement(data) {
    var a = data.announcement;
    annMessage.value = a ? a.message : '';
    annUntil.value = a ? a.until : '';
    annClosable.checked = a ? !!a.closable : true;
    annRemove.classList.toggle('hidden', !a);
    annError.classList.add('hidden');
    var state = document.getElementById('announcement-state');
    if (!a) state.textContent = 'None set';
    else if (data.showing) state.textContent = a.until ? 'Showing until the end of ' + new Date(a.until + 'T12:00:00').toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' }) : 'Showing';
    else state.textContent = 'Ended, no longer shown';
  }
  function loadAnnouncement() {
    return api('/api/admin/announcement').then(showAnnouncement);
  }
  document.getElementById('announcement-form').addEventListener('submit', function (e) {
    e.preventDefault();
    var btn = document.getElementById('announcement-save-btn');
    btn.disabled = true;
    api('/api/admin/announcement', {
      method: 'PUT',
      body: JSON.stringify({ message: annMessage.value, until: annUntil.value, closable: annClosable.checked }),
    }).then(function (data) {
      showAnnouncement(data);
      btn.textContent = 'Saved';
      setTimeout(function () { btn.textContent = 'Save'; }, 2000);
    }).catch(function (err) {
      annError.textContent = err.message;
      annError.classList.remove('hidden');
    }).then(function () { btn.disabled = false; });
  });
  annRemove.addEventListener('click', function () {
    openAction('Remove the announcement?', 'Remove', true, function (body) {
      body.appendChild(el('p', '', 'It disappears from every dashboard straight away.'));
    }, function () {
      return api('/api/admin/announcement', { method: 'DELETE' }).then(function (data) {
        closeAction();
        showAnnouncement(data);
      });
    });
  });

  // ---- Start ----
  api('/api/me').then(function (me) {
    if (!me.authenticated) { window.location.href = '/login'; return; }
    if (!me.isSiteAdmin) { window.location.href = '/dashboard'; return; }
    state.myEmail = me.email;
    document.getElementById('admin-view').classList.remove('hidden');
    showTab();
  });
})();
