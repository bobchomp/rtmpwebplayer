(function () {
  var dashboardView = document.getElementById('dashboard-view');
  var logoutBtn = document.getElementById('logout-btn');

  var listView = document.getElementById('channel-list-view');
  var detailView = document.getElementById('channel-detail-view');
  var headerChannelActions = document.getElementById('header-channel-actions');
  var statsView = document.getElementById('stats-view');
  var tokensView = document.getElementById('tokens-view');
  var tokensMenu = document.getElementById('tokens-menu');
  var tokensDocsView = document.getElementById('tokens-docs-view');
  var tokensFindView = document.getElementById('tokens-find-view');
  var tokensViewingView = document.getElementById('tokens-viewing-view');
  var howItWorksView = document.getElementById('how-it-works-view');
  var howToUseView = document.getElementById('how-to-use-view');
  var streamTestView = document.getElementById('stream-test-view');

  var createForm = document.getElementById('create-form');
  var createChannelBtn = document.getElementById('create-channel-btn');
  var createChannelModalBackdrop = document.getElementById('create-channel-modal-backdrop');
  var createChannelCancelBtn = document.getElementById('create-channel-cancel-btn');
  var channelsList = document.getElementById('channels-list');
  var emptyState = document.getElementById('empty-state');
  var channelRowTemplate = document.getElementById('channel-row-template');
  var outputRowTemplate = document.getElementById('output-row-template');

  var config = { publicHost: window.location.hostname, rtmpHost: window.location.hostname, rtmpPort: 1935 };
  var listRefreshTimer = null;
  var detailPollTimer = null;
  var detailQuickTimer = null;
  var currentChannelId = null;
  var currentChannelMetadata = { title: '', description: '' };
  var detailListenersWired = false;

  function api(url, opts) {
    opts = opts || {};
    opts.headers = Object.assign({ 'Content-Type': 'application/json' }, opts.headers || {});
    return fetch(url, opts).then(function (res) {
      // Session ended (expired, logged out elsewhere) - go back to login
      // rather than letting every action fail with "Unauthorized".
      if (res.status === 401) {
        window.location.href = '/login';
        return new Promise(function () {});
      }
      if (!res.ok) {
        return res.json().catch(function () { return {}; }).then(function (body) {
          throw new Error(body.error || ('Request failed: ' + res.status));
        });
      }
      return res.status === 204 ? null : res.json();
    });
  }

  function embedOrigin() {
    return window.location.origin;
  }

  function wireCopyButtons(root) {
    root.querySelectorAll('.copy-btn').forEach(function (btn) {
      if (btn.dataset.wired) return;
      btn.dataset.wired = '1';
      btn.addEventListener('click', function () {
        var targetId = btn.getAttribute('data-target');
        var input = document.getElementById(targetId);
        if (!input) return;
        navigator.clipboard.writeText(input.value).then(function () {
          var original = btn.textContent;
          btn.textContent = 'Copied!';
          btn.classList.add('copied');
          setTimeout(function () {
            btn.textContent = original;
            btn.classList.remove('copied');
          }, 1500);
        });
      });
    });
  }

  // What this account may use (set in the admin panel; see /api/me).
  var accountFeatures = { signedTokens: true, youtube: true, facebook: true, publicLink: true };
  // Site admins (ADMIN_ACCOUNT) also get the admin panel button and Stream test.
  var isSiteAdmin = false;

  // ===================== Popups =====================
  // The dashboard's own confirm and alert, in place of the browser's.
  // confirmDialog({ title, message, confirmText, danger }) resolves true if
  // confirmed, false if cancelled (Cancel, Escape or a click outside).
  // showAlert(message) shows a message with just an OK button.

  var dialogBackdrop = document.getElementById('dialog-backdrop');
  var dialogTitle = document.getElementById('dialog-title');
  var dialogMessage = document.getElementById('dialog-message');
  var dialogOkBtn = document.getElementById('dialog-ok-btn');
  var dialogCancelBtn = document.getElementById('dialog-cancel-btn');
  var dialogQueue = Promise.resolve();
  var dialogClose = null;

  function openDialog(opts) {
    return new Promise(function (resolve) {
      var returnFocus = document.activeElement;
      dialogTitle.textContent = opts.title || '';
      dialogMessage.textContent = opts.message || '';
      dialogMessage.classList.toggle('hidden', !opts.message);
      dialogOkBtn.textContent = opts.confirmText || 'OK';
      dialogOkBtn.classList.toggle('destructive', !!opts.danger);
      dialogCancelBtn.classList.toggle('hidden', opts.cancelText === null);
      dialogCancelBtn.textContent = opts.cancelText || 'Cancel';
      dialogBackdrop.classList.remove('hidden');
      // A destructive action starts on Cancel, so Enter doesn't delete.
      (opts.danger ? dialogCancelBtn : dialogOkBtn).focus();
      dialogClose = function (result) {
        dialogClose = null;
        dialogBackdrop.classList.add('hidden');
        if (returnFocus && returnFocus.focus) returnFocus.focus();
        resolve(result);
      };
    });
  }

  function confirmDialog(opts) {
    // One at a time: a second request waits for the first to close.
    var next = dialogQueue.then(function () { return openDialog(opts); });
    dialogQueue = next.catch(function () {});
    return next;
  }

  function showAlert(message) {
    return confirmDialog({ title: 'That didn\'t work', message: message, confirmText: 'OK', cancelText: null });
  }

  dialogOkBtn.addEventListener('click', function () { if (dialogClose) dialogClose(true); });
  dialogCancelBtn.addEventListener('click', function () { if (dialogClose) dialogClose(false); });
  dialogBackdrop.addEventListener('click', function (e) { if (e.target === dialogBackdrop && dialogClose) dialogClose(false); });
  document.addEventListener('keydown', function (e) {
    if (!dialogClose) return;
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); dialogClose(false); }
    // Keep Tab inside the popup.
    if (e.key === 'Tab') {
      var buttons = [dialogCancelBtn, dialogOkBtn].filter(function (b) { return !b.classList.contains('hidden'); });
      var i = buttons.indexOf(document.activeElement);
      e.preventDefault();
      buttons[(i + (e.shiftKey ? buttons.length - 1 : 1)) % buttons.length].focus();
    }
  }, true);

  // ===================== Routing =====================

  function parseRoute() {
    var hash = window.location.hash || '#/';
    var match = hash.match(/^#\/channel\/([^/]+)/);
    if (match) return { view: 'detail', channelId: decodeURIComponent(match[1]) };
    if (hash === '#/stats') return { view: 'stats' };
    if (hash === '#/signed-tokens') return { view: 'tokens' };
    if (hash === '#/signed-tokens/docs') return { view: 'tokens-docs' };
    if (hash === '#/signed-tokens/find') return { view: 'tokens-find' };
    if (hash === '#/signed-tokens/viewing') return { view: 'tokens-viewing' };
    if (hash === '#/how-it-works') return { view: 'how-it-works' };
    if (hash === '#/how-to-use') return { view: 'how-to-use' };
    if (hash === '#/stream-test') return { view: 'stream-test' };
    return { view: 'list' };
  }

  function route() {
    if (listRefreshTimer) { clearInterval(listRefreshTimer); listRefreshTimer = null; }
    if (detailPollTimer) { clearInterval(detailPollTimer); detailPollTimer = null; }
    if (detailQuickTimer) { clearInterval(detailQuickTimer); detailQuickTimer = null; }

    var r = parseRoute();
    listView.classList.add('hidden');
    detailView.classList.add('hidden');
    headerChannelActions.classList.add('hidden');
    statsView.classList.add('hidden');
    tokensView.classList.add('hidden');
    tokensDocsView.classList.add('hidden');
    tokensFindView.classList.add('hidden');
    tokensViewingView.classList.add('hidden');
    howItWorksView.classList.add('hidden');
    howToUseView.classList.add('hidden');
    streamTestView.classList.add('hidden');

    if (r.view === 'detail') {
      detailView.classList.remove('hidden');
      headerChannelActions.classList.remove('hidden');
      loadChannelDetail(r.channelId);
      detailPollTimer = setInterval(pollLiveStatus, 5000);
      detailQuickTimer = setInterval(quickStatusCheck, 1500);
    } else if (r.view === 'stats') {
      document.title = 'Stats · RTMP Web Player';
      statsView.classList.remove('hidden');
      loadStats();
    } else if (r.view === 'tokens') {
      document.title = 'Signed Tokens · RTMP Web Player';
      tokensView.classList.remove('hidden');
      loadTokensPage();
    } else if (r.view === 'tokens-docs') {
      document.title = 'Signed Tokens documentation · RTMP Web Player';
      tokensDocsView.classList.remove('hidden');
      loadTokensDocs();
    } else if (r.view === 'tokens-find') {
      document.title = 'Find the viewer · RTMP Web Player';
      tokensFindView.classList.remove('hidden');
      loadFindViewer();
    } else if (r.view === 'tokens-viewing') {
      document.title = 'Viewing records · RTMP Web Player';
      tokensViewingView.classList.remove('hidden');
      loadViewingRecords();
    } else if (r.view === 'how-it-works') {
      document.title = 'How it works · RTMP Web Player';
      howItWorksView.classList.remove('hidden');
    } else if (r.view === 'how-to-use') {
      document.title = 'How to use · RTMP Web Player';
      howToUseView.classList.remove('hidden');
    } else if (r.view === 'stream-test' && !isSiteAdmin) {
      // Stream test is for site admins only.
      window.location.hash = '#/';
      return;
    } else if (r.view === 'stream-test') {
      document.title = 'Stream test · RTMP Web Player';
      streamTestView.classList.remove('hidden');
    } else {
      document.title = 'Channels · RTMP Web Player';
      listView.classList.remove('hidden');
      loadChannelList();
      listRefreshTimer = setInterval(loadChannelList, 10000);
    }
  }

  window.addEventListener('hashchange', route);

  // ===================== Channel list view =====================

  function loadChannelList() {
    return api('/api/channels').then(function (channels) {
      channelsList.innerHTML = '';
      emptyState.classList.toggle('hidden', channels.length > 0);
      channels.forEach(function (channel) {
        var node = channelRowTemplate.content.firstElementChild.cloneNode(true);
        node.href = '#/channel/' + encodeURIComponent(channel.id);
        node.querySelector('.channel-row-name').textContent = channel.name;
        node.querySelector('.live-badge').classList.toggle('hidden', !channel.isLive);
        var thumbFile = channel.activeLiveThumbnail || channel.activeCoverImage;
        if (thumbFile) {
          node.querySelector('.channel-row-thumb').style.backgroundImage = 'url(/uploads/' + thumbFile + ')';
        }
        channelsList.appendChild(node);
      });
    });
  }

  function closeCreateChannelModal() {
    createChannelModalBackdrop.classList.add('hidden');
    createForm.reset();
  }

  createChannelBtn.addEventListener('click', function () {
    createChannelModalBackdrop.classList.remove('hidden');
    document.getElementById('new-channel-name').focus();
  });
  createChannelCancelBtn.addEventListener('click', closeCreateChannelModal);
  createChannelModalBackdrop.addEventListener('click', function (e) {
    if (e.target === createChannelModalBackdrop) closeCreateChannelModal();
  });

  createForm.addEventListener('submit', function (e) {
    e.preventDefault();
    var input = document.getElementById('new-channel-name');
    var name = input.value.trim();
    if (!name) return;
    api('/api/channels', { method: 'POST', body: JSON.stringify({ name: name }) })
      .then(function (channel) {
        closeCreateChannelModal();
        window.location.hash = '#/channel/' + encodeURIComponent(channel.id);
      })
      .catch(function (err) { showAlert(err.message); });
  });

  // ===================== Stats view =====================

  var statsChannelFilter = document.getElementById('stats-channel-filter');
  enhanceSelect(statsChannelFilter, { field: true });
  var statsFromFilter = document.getElementById('stats-from-filter');
  var statsToFilter = document.getElementById('stats-to-filter');
  var statsTodayBtn = document.getElementById('stats-today-btn');
  var statsExportBtn = document.getElementById('stats-export-btn');
  var statsExportXlsxBtn = document.getElementById('stats-export-xlsx-btn');
  var statsExportPdfBtn = document.getElementById('stats-export-pdf-btn');
  var statsExportTemplateBtn = document.getElementById('stats-export-template-btn');
  var statsTableBody = document.getElementById('stats-table-body');
  var statsEmpty = document.getElementById('stats-empty');
  var statsRowTemplate = document.getElementById('stats-row-template');
  var statsSelectAllCheckbox = document.getElementById('stats-select-all');
  var statsDeleteSelectedBtn = document.getElementById('stats-delete-selected-btn');
  var statsSelectedCount = document.getElementById('stats-selected-count');
  var statsListenersWired = false;
  // Row ids currently checked - cleared on every reload (filter change,
  // delete, etc.) rather than persisted across them, since the underlying
  // row set can change out from under a stale selection.
  var statsSelectedIds = {};
  var statsChannelsCache = [];

  var statsPlatformsStatusText = document.getElementById('stats-platforms-status-text');
  var statsPlatformsRefreshBtn = document.getElementById('stats-platforms-refresh-btn');
  var statsCurrentPlayIds = [];

  function pad2(n) { return n < 10 ? '0' + n : '' + n; }

  function formatPlayDate(iso) {
    var d = new Date(iso);
    return pad2(d.getDate()) + '/' + pad2(d.getMonth() + 1) + '/' + d.getFullYear() +
      ' ' + pad2(d.getHours()) + ':' + pad2(d.getMinutes());
  }

  function statsQuery() {
    var params = new URLSearchParams();
    if (statsChannelFilter.value) params.set('channelId', statsChannelFilter.value);
    if (statsFromFilter.value) params.set('from', statsFromFilter.value);
    if (statsToFilter.value) params.set('to', statsToFilter.value + 'T23:59:59.999');
    return params.toString();
  }

  function loadStats() {
    var query = statsQuery();
    statsExportBtn.href = '/api/stats/export.csv' + (query ? '?' + query : '');
    statsExportXlsxBtn.href = '/api/stats/export.xlsx' + (query ? '?' + query : '');
    statsExportPdfBtn.href = '/api/stats/export.pdf' + (query ? '?' + query : '');
    // Only makes sense for one channel's own services - "All channels" would
    // mix different channels' streams into the same date+AM/PM buckets.
    // Always the trailing 6 months server-side, so From/To aren't included
    // here - they wouldn't do anything.
    statsExportTemplateBtn.href = '/api/stats/export-template.xlsx'
      + (statsChannelFilter.value ? '?channelId=' + encodeURIComponent(statsChannelFilter.value) : '');
    statsExportTemplateBtn.classList.toggle('disabled', !statsChannelFilter.value);
    statsExportTemplateBtn.title = statsChannelFilter.value
      ? 'Exports this channel\'s last 6 months, whatever the From and To dates are set to'
      : 'Choose a channel above to export in the template';

    return api('/api/stats' + (query ? '?' + query : '')).then(function (data) {
      statsChannelsCache = data.channels;
      var selected = statsChannelFilter.value;
      statsChannelFilter.innerHTML = '';
      var allOption = document.createElement('option');
      allOption.value = '';
      allOption.textContent = 'All channels';
      statsChannelFilter.appendChild(allOption);
      data.channels.forEach(function (c) {
        var opt = document.createElement('option');
        opt.value = c.id;
        opt.textContent = c.name;
        statsChannelFilter.appendChild(opt);
      });
      statsChannelFilter.value = selected;
      statsChannelFilter.syncAppSelect();

      statsTableBody.innerHTML = '';
      statsEmpty.classList.toggle('hidden', data.plays.length > 0);
      statsSelectedIds = {};
      statsCurrentPlayIds = data.plays.map(function (p) { return p.id; });
      // Viewer ID and Match only when there are Signed Tokens rows.
      statsTableBody.closest('table').classList.toggle('show-viewer-cols', data.plays.some(function (p) { return p.viewerId; }));
      data.plays.forEach(function (p) {
        var row = statsRowTemplate.content.firstElementChild.cloneNode(true);
        var checkbox = row.querySelector('.stats-row-checkbox');
        checkbox.addEventListener('change', function () {
          if (checkbox.checked) {
            statsSelectedIds[p.id] = true;
          } else {
            delete statsSelectedIds[p.id];
          }
          updateStatsSelectionUi();
        });
        row.querySelector('.stats-col-latest').textContent = formatPlayDate(p.latestPlayAt);
        row.querySelector('.stats-col-channel').textContent = p.channelName;
        row.querySelector('.stats-col-title').textContent = p.title;
        row.querySelector('.stats-col-description').textContent = p.description || '';
        row.querySelector('.stats-col-platform').textContent = p.platformLabel || '';
        row.querySelector('.stats-col-viewer').textContent = p.viewerId || '';
        row.querySelector('.stats-col-match').textContent = p.matchTitle || '';
        row.querySelector('.stats-col-views').textContent = p.views != null ? p.views : '';
        row.querySelector('.stats-col-peak').textContent = p.peakLiveViewers != null ? p.peakLiveViewers : '';
        row.querySelector('.stats-col-avg').textContent = p.avgLiveViewers != null ? p.avgLiveViewers : '';
        row.querySelector('.stats-col-type').textContent = p.type || '';
        row.querySelector('.stats-col-ip').textContent = p.ip || '';
        row.querySelector('.stats-col-country').textContent = p.country || '';
        row.querySelector('.stats-col-region').textContent = p.region || '';
        row.querySelector('.stats-col-city').textContent = p.city || '';
        row.querySelector('.stats-col-first').textContent = formatPlayDate(p.firstPlayAt);
        statsTableBody.appendChild(row);
      });
      updateStatsSelectionUi();
    });
  }

  function updateStatsSelectionUi() {
    var selectedCount = Object.keys(statsSelectedIds).length;
    statsDeleteSelectedBtn.classList.toggle('hidden', selectedCount === 0);
    statsSelectedCount.textContent = String(selectedCount);
    statsSelectAllCheckbox.checked = statsCurrentPlayIds.length > 0 && selectedCount === statsCurrentPlayIds.length;
    statsSelectAllCheckbox.indeterminate = selectedCount > 0 && selectedCount < statsCurrentPlayIds.length;
  }

  function wireStatsEventListeners() {
    if (statsListenersWired) return;
    statsListenersWired = true;
    statsChannelFilter.addEventListener('change', loadStats);
    statsFromFilter.addEventListener('change', loadStats);
    statsToFilter.addEventListener('change', loadStats);
    statsTodayBtn.addEventListener('click', function () {
      var d = new Date();
      var today = d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate());
      statsFromFilter.value = today;
      statsToFilter.value = today;
      loadStats();
    });
    statsSelectAllCheckbox.addEventListener('change', function () {
      var checked = statsSelectAllCheckbox.checked;
      statsSelectedIds = {};
      if (checked) {
        statsCurrentPlayIds.forEach(function (id) { statsSelectedIds[id] = true; });
      }
      var rowCheckboxes = statsTableBody.querySelectorAll('.stats-row-checkbox');
      for (var i = 0; i < rowCheckboxes.length; i++) rowCheckboxes[i].checked = checked;
      updateStatsSelectionUi();
    });
    statsDeleteSelectedBtn.addEventListener('click', function () {
      var ids = Object.keys(statsSelectedIds);
      if (!ids.length) return;
      var rows = ids.length + ' selected row' + (ids.length === 1 ? '' : 's');
      confirmDialog({ title: 'Delete ' + rows + '?', message: 'This can\'t be undone.', confirmText: 'Delete', danger: true }).then(function (ok) {
        if (!ok) return;
        api('/api/stats', { method: 'DELETE', body: JSON.stringify({ ids: ids }) })
          .then(loadStats)
          .catch(function (err) { showAlert(err.message); });
      });
    });

    statsPlatformsRefreshBtn.addEventListener('click', function () {
      statsPlatformsRefreshBtn.disabled = true;
      statsPlatformsStatusText.classList.remove('error');
      statsPlatformsStatusText.textContent = 'Asking YouTube and Facebook for the latest views\u2026';
      api('/api/stats/platforms/refresh', { method: 'POST' })
        .then(function (result) {
          var when = new Date().toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
          if (result.problems && result.problems.length) {
            statsPlatformsStatusText.classList.add('error');
            statsPlatformsStatusText.textContent = 'Updated at ' + when + ', but some failed: ' + result.problems.join(' ');
          } else {
            statsPlatformsStatusText.textContent = result.refreshed
              ? 'Updated ' + result.refreshed + ' stream' + (result.refreshed === 1 ? '' : 's') + ' at ' + when + '.'
              : 'No YouTube or Facebook streams in the last five weeks to update.';
          }
          return loadStats();
        })
        .catch(function (err) {
          statsPlatformsStatusText.classList.add('error');
          statsPlatformsStatusText.textContent = 'Couldn\'t update the views: ' + err.message;
        })
        .then(function () { statsPlatformsRefreshBtn.disabled = false; });
    });
  }
  wireStatsEventListeners();

  // ===================== Channel detail view =====================

  var detailName = document.getElementById('detail-name');
  var settingsChannelName = document.getElementById('settings-channel-name');

  var detailOfflineBadge = document.getElementById('detail-offline-badge');
  var detailWebsiteViewers = document.getElementById('detail-website-viewers');
  // Latest counts from /viewers, kept so rows re-rendered between polls
  // get their pills straight back. Null while the channel is offline.
  var lastViewerCounts = null;
  var detailOfflineInfo = document.getElementById('detail-offline-info');
  var detailStartingInfo = document.getElementById('detail-starting-info');
  var previewShowsLive = null;
  var previewShowsStarting = null;
  var detailPreviewIframe = document.getElementById('detail-preview-iframe');
  var detailRtmpUrl = document.getElementById('detail-rtmp-url');
  var detailStreamKey = document.getElementById('detail-stream-key');
  var detailRevealBtn = document.getElementById('detail-reveal-btn');
  var detailRegenBtn = document.getElementById('detail-regen-btn');
  var detailEmbedCode = document.getElementById('detail-embed-code');

  var detailWebsiteToggle = document.getElementById('detail-website-toggle');
  var detailWebsiteHint = document.getElementById('detail-website-hint');
  var websiteHtmlBtn = document.getElementById('website-html-btn');
  var detailWebsiteMode = document.getElementById('detail-website-mode');
  enhanceSelect(detailWebsiteMode);
  var websiteHtmlModalBackdrop = document.getElementById('website-html-modal-backdrop');
  var websiteHtmlCloseBtn = document.getElementById('website-html-close-btn');

  var channelSettingsBtn = document.getElementById('channel-settings-btn');
  var channelSettingsBackdrop = document.getElementById('channel-settings-modal-backdrop');
  var settingsCountryChips = document.getElementById('settings-country-chips');
  var settingsCountryAdd = document.getElementById('settings-country-add');
  var settingsCountryMessage = document.getElementById('settings-country-message');
  var settingsWatermarkCorner = document.getElementById('settings-watermark-corner');
  var settingsWatermarkStrength = document.getElementById('settings-watermark-strength');
  var settingsWatermarkCode = document.getElementById('settings-watermark-code');
  var settingsPromptTitles = document.getElementById('settings-prompt-titles');
  var settingsPromptThumbnail = document.getElementById('settings-prompt-thumbnail');
  var settingsQuoteTitles = document.getElementById('settings-quote-titles');
  var settingsShowTitles = document.getElementById('settings-show-titles');
  var settingsLiveBadge = document.getElementById('settings-live-badge');
  // With titles off, the two settings about them are hidden.
  function syncTitleSettings() {
    document.getElementById('settings-prompt-titles-row').classList.toggle('hidden', !settingsShowTitles.checked);
    document.getElementById('settings-quote-titles-row').classList.toggle('hidden', !settingsShowTitles.checked);
  }
  settingsShowTitles.addEventListener('change', syncTitleSettings);
  var settingsLowVersion = document.getElementById('settings-low-version');
  var detailLowRow = document.getElementById('detail-low-row');
  var detailLowKey = document.getElementById('detail-low-key');
  var detailLowRevealBtn = document.getElementById('detail-low-reveal-btn');
  var currentChannelData = null;
  var settingsCountries = [];
  var editMetadataBtn = document.getElementById('edit-metadata-btn');
  var metadataModalBackdrop = document.getElementById('metadata-modal-backdrop');
  var metadataTitleInput = document.getElementById('metadata-title-input');
  var metadataDescriptionInput = document.getElementById('metadata-description-input');
  var metadataSaveBtn = document.getElementById('metadata-save-btn');
  var metadataCancelBtn = document.getElementById('metadata-cancel-btn');
  var metadataModalHeading = document.getElementById('metadata-modal-heading');
  var metadataModalHint = document.getElementById('metadata-modal-hint');
  var metadataPromptChannel = null; // set while it's open as the prompt on opening a channel

  var detailOutputsList = document.getElementById('detail-outputs-list');
  var websiteOutputRow = document.getElementById('website-output-row');
  var allOutputsRow = document.getElementById('all-outputs-row');
  var allOutputsToggle = document.getElementById('all-outputs-toggle');
  var draggingOutput = null;

  var addOutputBtn = document.getElementById('add-output-btn');
  var addOutputModalBackdrop = document.getElementById('add-output-modal-backdrop');
  var addOutputTypeRow = document.getElementById('add-output-type-row');
  var addOutputTypeRtmpBtn = document.getElementById('add-output-type-rtmp');
  var addOutputTypePublicLinkBtn = document.getElementById('add-output-type-public-link');
  var addOutputTypeAudioBtn = document.getElementById('add-output-type-audio');
  var addOutputTypeYoutubeBtn = document.getElementById('add-output-type-youtube');
  var addOutputTypeFacebookBtn = document.getElementById('add-output-type-facebook');
  var facebookPageModalBackdrop = document.getElementById('facebook-page-modal-backdrop');
  var facebookPageList = document.getElementById('facebook-page-list');
  var facebookPageCancelBtn = document.getElementById('facebook-page-cancel-btn');
  var youtubeOutputRowTemplate = document.getElementById('youtube-output-row-template');
  var addOutputRtmpForm = document.getElementById('add-output-rtmp-form');
  var addOutputCancelBtn = document.getElementById('add-output-cancel-btn');
  var newOutputName = document.getElementById('new-output-name');
  var newOutputRtmpUrl = document.getElementById('new-output-rtmp-url');
  var newOutputStreamKey = document.getElementById('new-output-stream-key');

  var editOutputModalBackdrop = document.getElementById('edit-output-modal-backdrop');
  var editOutputForm = document.getElementById('edit-output-form');
  var editOutputCancelBtn = document.getElementById('edit-output-cancel-btn');
  var editOutputName = document.getElementById('edit-output-name');
  var editOutputRtmpUrl = document.getElementById('edit-output-rtmp-url');
  var editOutputStreamKey = document.getElementById('edit-output-stream-key');
  var editingOutputId = null;

  var detailCoverGallery = document.getElementById('detail-cover-gallery');
  var detailCoverUploadInput = document.getElementById('detail-cover-upload-input');
  var detailThumbGallery = document.getElementById('detail-thumb-gallery');
  var detailThumbUploadInput = document.getElementById('detail-thumb-upload-input');

  var imageRenameModalBackdrop = document.getElementById('image-rename-modal-backdrop');
  var imageRenameInput = document.getElementById('image-rename-input');
  var imageRenameSaveBtn = document.getElementById('image-rename-save-btn');
  var imageRenameCancelBtn = document.getElementById('image-rename-cancel-btn');
  var imageRenameTarget = null; // { routeSegment, filename }

  var thumbPickerModalBackdrop = document.getElementById('thumb-picker-modal-backdrop');
  var thumbPickerGallery = document.getElementById('thumb-picker-gallery');
  var thumbPickerSkipBtn = document.getElementById('thumb-picker-skip-btn');
  var thumbPickerUploadInput = document.getElementById('thumb-picker-upload-input');
  var THUMB_POPUP_REMEMBER_MS = 2 * 60 * 60 * 1000;

  function loadChannelDetail(channelId) {
    currentChannelId = channelId;
    wireDetailEventListeners();
    return refreshChannelDetail().then(function (channel) {
      // First the titles, then (once that's closed) the thumbnail.
      if (channel && !maybeShowTitlePopup(channel)) maybeShowThumbPopup(channel);
      // Back from Facebook's sign-in with several Pages to choose from.
      if (/\/facebook-page$/.test(window.location.hash)) showFacebookPagePicker();
    });
  }

  function showFacebookPagePicker() {
    history.replaceState(null, '', '#/channel/' + encodeURIComponent(currentChannelId));
    api('/api/facebook/pending').then(function (data) {
      if (!data.pages || !data.pages.length) return;
      facebookPageList.innerHTML = '';
      data.pages.forEach(function (page) {
        var btn = document.createElement('button');
        btn.className = 'secondary';
        btn.textContent = page.name;
        btn.addEventListener('click', function () {
          api('/api/facebook/pick', { method: 'POST', body: JSON.stringify({ pageId: page.id }) })
            .then(function () {
              facebookPageModalBackdrop.classList.add('hidden');
              return refreshChannelDetail();
            })
            .catch(function (err) { showAlert(err.message); });
        });
        facebookPageList.appendChild(btn);
      });
      facebookPageModalBackdrop.classList.remove('hidden');
    }).catch(function () {});
  }

  function refreshChannelDetail() {
    return api('/api/channels/' + currentChannelId)
      .then(function (channel) {
        renderChannelDetail(channel);
        return channel;
      })
      .catch(function (err) {
        showAlert(err.message);
        window.location.hash = '#/';
      });
  }

  // Prompts the admin to pick a live thumbnail the moment a channel's page
  // is opened, but only when there's an actual choice to make (2+ uploaded)
  // and only once per channel per browser every couple hours - re-asking on
  // every visit would just be noise once someone's already decided.
  function thumbPopupStorageKey(channelId) {
    return 'liveThumbPopupUntil:' + channelId;
  }

  function renderThumbPickerGallery(channel) {
    thumbPickerGallery.innerHTML = '';
    var names = channel.liveThumbnailNames || {};
    (channel.liveThumbnails || []).forEach(function (filename) {
      var item = document.createElement('div');
      item.className = 'gallery-item' + (filename === channel.activeLiveThumbnail ? ' active' : '');

      var visual = document.createElement('div');
      visual.className = 'gallery-item-visual';

      var img = document.createElement('img');
      img.src = '/uploads/' + filename;
      img.alt = '';
      img.title = 'Use this thumbnail';
      img.addEventListener('click', function () {
        api('/api/channels/' + channel.id + '/live-thumbnails/' + encodeURIComponent(filename) + '/activate', { method: 'POST' })
          .then(function () {
            dismissThumbPopup(channel.id);
            return refreshChannelDetail();
          })
          .catch(function (err) { showAlert(err.message); });
      });
      visual.appendChild(img);

      if (filename === channel.activeLiveThumbnail) {
        var badge = document.createElement('span');
        badge.className = 'gallery-active-badge';
        badge.textContent = 'ACTIVE';
        visual.appendChild(badge);
      }

      item.appendChild(visual);

      var name = document.createElement('div');
      name.className = 'gallery-item-name';
      name.textContent = names[filename] || 'Untitled';
      item.appendChild(name);

      thumbPickerGallery.appendChild(item);
    });
  }

  // Like the thumbnail prompt: opening a channel's page asks for this
  // stream's title and description, at most once per channel per browser
  // every couple of hours. Returns true if it opened.
  function titlePopupStorageKey(channelId) {
    return 'titlePopupUntil:' + channelId;
  }

  function openMetadataModal(promptChannel) {
    metadataPromptChannel = promptChannel || null;
    metadataModalHeading.textContent = promptChannel ? 'Set the titles for this stream' : 'Title & description';
    // The prompt has no explanation line; the Edit button's window keeps its own.
    metadataModalHint.classList.toggle('hidden', !!promptChannel);
    metadataCancelBtn.textContent = promptChannel ? 'Keep current' : 'Cancel';
    metadataTitleInput.value = currentChannelMetadata.title;
    metadataDescriptionInput.value = currentChannelMetadata.description;
    metadataModalBackdrop.classList.remove('hidden');
    metadataTitleInput.focus();
  }

  // Closes the title window; if it was the prompt, remembers that and
  // moves on to the thumbnail prompt.
  function closeMetadataModal(channel) {
    metadataModalBackdrop.classList.add('hidden');
    var prompted = metadataPromptChannel;
    metadataPromptChannel = null;
    if (!prompted) return;
    localStorage.setItem(titlePopupStorageKey(prompted.id), String(Date.now() + THUMB_POPUP_REMEMBER_MS));
    if (prompted.id === currentChannelId) maybeShowThumbPopup(channel || prompted);
  }

  function maybeShowTitlePopup(channel) {
    if (channel.promptTitles === false) return false; // switched off in Settings
    if (channel.showTitles === false) return false; // titles not used at all
    var dismissedUntil = Number(localStorage.getItem(titlePopupStorageKey(channel.id)));
    if (dismissedUntil && Date.now() < dismissedUntil) return false;
    openMetadataModal(channel);
    return true;
  }

  function maybeShowThumbPopup(channel) {
    if (channel.promptThumbnail === false) return; // switched off in Settings
    if ((channel.liveThumbnails || []).length < 2) return;
    var dismissedUntil = Number(localStorage.getItem(thumbPopupStorageKey(channel.id)));
    if (dismissedUntil && Date.now() < dismissedUntil) return;

    renderThumbPickerGallery(channel);
    thumbPickerModalBackdrop.classList.remove('hidden');
  }

  function dismissThumbPopup(channelId) {
    localStorage.setItem(thumbPopupStorageKey(channelId), String(Date.now() + THUMB_POPUP_REMEMBER_MS));
    thumbPickerModalBackdrop.classList.add('hidden');
  }

  // Lets an admin add a new candidate thumbnail without leaving the popup -
  // re-renders just the popup's gallery with the new option added, rather
  // than closing it, since the whole point of being here is still deciding.
  function uploadThumbFromPopup(file) {
    if (!file) return;
    var formData = new FormData();
    formData.append('image', file);
    fetch('/api/channels/' + currentChannelId + '/live-thumbnails', { method: 'POST', body: formData })
      .then(function (res) {
        if (!res.ok) throw new Error('Upload failed');
        return res.json();
      })
      .then(function (channel) {
        thumbPickerUploadInput.value = '';
        renderThumbPickerGallery(channel);
        return refreshChannelDetail();
      })
      .catch(function (err) { showAlert(err.message); });
  }

  // starting: the encoder is connected, but the channel isn't live yet (the
  // server waits a few seconds first) - shows a spinner instead of the
  // connection details.
  function updatePreviewState(isLive, channelId, starting) {
    starting = !!starting && !isLive;
    previewShowsLive = !!isLive;
    previewShowsStarting = starting;
    // No separate "live" badge here - the preview iframe (embed.html) shows
    // its own live/behind-live status internally, so a duplicate at the
    // dashboard level would just visually collide with it.
    detailOfflineBadge.classList.toggle('hidden', isLive);
    detailOfflineBadge.textContent = starting ? 'STARTING' : 'OFFLINE';
    detailOfflineInfo.classList.toggle('hidden', isLive || starting);
    detailStartingInfo.classList.toggle('hidden', !starting);
    detailPreviewIframe.classList.toggle('hidden', !isLive);

    if (isLive) {
      // Muted to start with - see ?muted=1 in embed.html.
      var expectedSrc = embedOrigin() + '/embed/' + channelId + '?muted=1&autoplay=1';
      if (detailPreviewIframe.getAttribute('src') !== expectedSrc) {
        detailPreviewIframe.src = expectedSrc;
      }
    } else if (detailPreviewIframe.getAttribute('src')) {
      detailPreviewIframe.removeAttribute('src');
    }
    if (!isLive) {
      lastViewerCounts = null;
      applyViewerPills();
    }
    renderBottomPanels(isLive);
  }

  // Admin-only, dashboard-only - fetched from a separate authenticated route
  // (never folded into the public /status endpoint above) so a viewer count
  // can never end up reachable from anything public.
  function pollViewerCount() {
    fetch('/api/channels/' + currentChannelId + '/viewers', { cache: 'no-store' })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (data) {
        if (!data || !currentChannelId) return;
        data.channelId = currentChannelId;
        lastViewerCounts = data;
        applyViewerPills();
      })
      .catch(function () {});
  }

  function setViewerPill(pill, count, verb) {
    var show = count != null;
    pill.classList.toggle('hidden', !show);
    if (show) pill.textContent = count + ' ' + (verb || 'watching');
  }

  // One pill per output that can be counted. Custom RTMP outputs can't, so
  // they never get one.
  function applyViewerPills() {
    var counts = lastViewerCounts && lastViewerCounts.channelId === currentChannelId ? lastViewerCounts : null;
    setViewerPill(detailWebsiteViewers, counts && counts.website);
    var audioPill = detailOutputsList.querySelector('[data-audio-pill]');
    if (audioPill) setViewerPill(audioPill, counts ? counts.audio : null, 'listening');
    var outputs = (counts && counts.outputs) || {};
    // All sources: everyone on every source that has a count.
    var total = null;
    if (counts) {
      total = (counts.website || 0) + (counts.audio || 0);
      Object.keys(outputs).forEach(function (id) { if (outputs[id] != null) total += outputs[id]; });
    }
    setViewerPill(document.getElementById('all-sources-viewers'), total);
    detailOutputsList.querySelectorAll('[data-viewer-output-id]').forEach(function (row) {
      setViewerPill(row.querySelector('.viewer-pill'), outputs[row.dataset.viewerOutputId]);
    });
    alignViewerPills();
  }

  // Lines the pills up in one column, level with the one after the longest
  // name. Skipped on phones, where the rows stack.
  var PILL_GAP = 8;
  function alignViewerPills() {
    var pills = Array.prototype.filter.call(document.querySelectorAll('.outputs-panel .viewer-pill'), function (pill) {
      pill.style.marginLeft = '';
      return !pill.classList.contains('hidden');
    });
    if (pills.length < 2 || window.innerWidth <= 560) return;
    var lefts = pills.map(function (pill) { return pill.getBoundingClientRect().left; });
    var furthest = Math.max.apply(null, lefts);
    pills.forEach(function (pill, i) { pill.style.marginLeft = (PILL_GAP + furthest - lefts[i]) + 'px'; });
  }
  window.addEventListener('resize', alignViewerPills);
  if (document.fonts && document.fonts.ready) document.fonts.ready.then(alignViewerPills);

  // Polled on an interval - only touches live/offline state, never the rest
  // of the form, so it can't clobber in-progress typing (e.g. a title or a
  // half-filled "add output" form) while the user is editing.
  function pollLiveStatus() {
    if (!currentChannelId) return;
    fetch('/api/channels/' + currentChannelId + '/status', { cache: 'no-store' })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (data) {
        if (!data) return;
        updatePreviewState(data.isLive, currentChannelId, data.starting);
        pollBottomPanels(data.isLive);
        refreshPlatformOutputs();
        if (data.isLive) pollViewerCount();
      })
      .catch(function () {});
  }

  // Between the regular polls: while not live, checks every 1.5s whether the
  // encoder has just connected (or the channel has just gone live), so the
  // "Stream starting" spinner appears straight away. Hands over to the full
  // poll the moment anything changes.
  function quickStatusCheck() {
    if (!currentChannelId || previewShowsLive) return;
    fetch('/api/channels/' + currentChannelId + '/status', { cache: 'no-store' })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (data) {
        if (!data || !currentChannelId) return;
        if (!!data.isLive !== previewShowsLive || (!!data.starting && !data.isLive) !== previewShowsStarting) {
          pollLiveStatus();
        }
      })
      .catch(function () {});
  }

  // Stretch the cover/thumbnail panel so its bottom lines up with the
  // bottom of the player, and grow the images to fill the space: the
  // biggest 16:9 size at which each gallery still fits. Only side by side;
  // when the columns stack the panel keeps its natural size.
  var detailPreviewPanel = document.getElementById('detail-preview-panel');
  var detailExtrasPanel = document.getElementById('detail-extras-panel');
  var GALLERY_GAP = 22;
  var MIN_THUMB_W = 72;
  var MAX_THUMB_W = 300;

  function largestThumbWidth(count, width, height) {
    for (var w = MAX_THUMB_W; w > MIN_THUMB_W; w -= 2) {
      var perRow = Math.max(1, Math.floor((width + GALLERY_GAP) / (w + GALLERY_GAP)));
      if (perRow === 1 && w > width) continue;
      var rows = Math.ceil(count / perRow);
      if (rows * (w * 9 / 16) + (rows - 1) * GALLERY_GAP <= height) return w;
    }
    return MIN_THUMB_W;
  }

  function fitDetailExtras() {
    var galleries = [detailCoverGallery, detailThumbGallery];
    detailExtrasPanel.style.minHeight = '';
    galleries.forEach(function (g) { g.style.removeProperty('--thumb-w'); g.classList.remove('gallery-big'); });
    if (detailView.classList.contains('hidden')) return;

    var sideBySide = detailPreviewPanel.getBoundingClientRect().right <= detailExtrasPanel.getBoundingClientRect().left;
    if (!sideBySide) return;
    var target = detailPreviewPanel.getBoundingClientRect().bottom;
    var panelBox = detailExtrasPanel.getBoundingClientRect();
    if (panelBox.bottom >= target) return;

    var padBottom = parseFloat(getComputedStyle(detailExtrasPanel).paddingBottom) || 0;
    // Measure both galleries before growing either: growing one makes the
    // panel taller, which would hide the other's spare room.
    var sizes = galleries.map(function (g) {
      var count = g.querySelectorAll('.gallery-item').length;
      var slack = (target - padBottom) - g.parentNode.getBoundingClientRect().bottom;
      return count && slack > 0 ? largestThumbWidth(count, g.clientWidth, g.clientHeight + slack) : null;
    });
    // Both galleries use the same size, so they match side by side.
    var fits = sizes.filter(function (s) { return s; });
    var size = fits.length ? Math.min.apply(null, fits) : null;
    galleries.forEach(function (g, i) {
      if (!size || !sizes[i]) return;
      g.style.setProperty('--thumb-w', size + 'px');
      g.classList.toggle('gallery-big', size >= 140);
    });
    detailExtrasPanel.style.minHeight = Math.max(0, Math.round(target - detailExtrasPanel.getBoundingClientRect().top)) + 'px';
  }

  if (window.ResizeObserver) {
    // Not the extras panel itself, which this resizes.
    var extrasObserver = new ResizeObserver(function () { fitDetailExtras(); });
    extrasObserver.observe(detailPreviewPanel);
    extrasObserver.observe(document.querySelector('.outputs-panel'));
  } else {
    window.addEventListener('resize', fitDetailExtras);
  }

  function renderGallery(galleryEl, channel, listField, activeField, routeSegment, namesField) {
    var list = channel[listField] || [];
    var names = channel[namesField] || {};
    galleryEl.innerHTML = '';
    if (list.length === 0) {
      var empty = document.createElement('span');
      empty.className = 'gallery-empty hint';
      empty.textContent = 'No images yet';
      galleryEl.appendChild(empty);
      return;
    }

    list.forEach(function (filename) {
      var item = document.createElement('div');
      item.className = 'gallery-item' + (filename === channel[activeField] ? ' active' : '');
      item.dataset.filename = filename;

      var img = document.createElement('img');
      img.draggable = false;
      img.src = '/uploads/' + filename;
      img.alt = '';
      img.title = 'Click to use this image';
      img.addEventListener('click', function () {
        api('/api/channels/' + channel.id + '/' + routeSegment + '/' + encodeURIComponent(filename) + '/activate', { method: 'POST' })
          .then(refreshChannelDetail)
          .catch(function (err) { showAlert(err.message); });
      });
      item.appendChild(img);

      if (filename === channel[activeField]) {
        var badge = document.createElement('span');
        badge.className = 'gallery-active-badge';
        badge.textContent = 'ACTIVE';
        item.appendChild(badge);
      }

      var editBtn = document.createElement('button');
      editBtn.className = 'gallery-edit';
      editBtn.textContent = '✎';
      editBtn.title = 'Name this image';
      editBtn.addEventListener('click', function () {
        openImageRenameModal(routeSegment, filename, names[filename]);
      });
      item.appendChild(editBtn);

      var removeBtn = document.createElement('button');
      removeBtn.className = 'gallery-remove';
      removeBtn.textContent = '×';
      removeBtn.title = 'Delete this image';
      removeBtn.addEventListener('click', function () {
        api('/api/channels/' + channel.id + '/' + routeSegment + '/' + encodeURIComponent(filename), { method: 'DELETE' })
          .then(refreshChannelDetail)
          .catch(function (err) { showAlert(err.message); });
      });
      item.appendChild(removeBtn);

      galleryEl.appendChild(item);
    });
  }

  function openImageRenameModal(routeSegment, filename, currentName) {
    imageRenameTarget = { routeSegment: routeSegment, filename: filename };
    imageRenameInput.value = currentName || '';
    document.getElementById('image-rename-preview').src = '/uploads/' + filename;
    imageRenameModalBackdrop.classList.remove('hidden');
    imageRenameInput.focus();
  }

  function closeImageRenameModal() {
    imageRenameModalBackdrop.classList.add('hidden');
    imageRenameTarget = null;
  }

  function uploadGalleryImage(routeSegment, file, inputEl) {
    if (!file) return;
    var formData = new FormData();
    formData.append('image', file);
    fetch('/api/channels/' + currentChannelId + '/' + routeSegment, { method: 'POST', body: formData })
      .then(function (res) {
        if (!res.ok) throw new Error('Upload failed');
        return res.json();
      })
      .then(function () {
        inputEl.value = '';
        return refreshChannelDetail();
      })
      .catch(function (err) { showAlert(err.message); });
  }

  // Direct YouTube/Facebook outputs share one row layout: what's connected,
  // the privacy new YouTube broadcasts get, the switch, and the status line.
  var PLATFORM_OUTPUTS = {
    youtube: { name: 'YouTube', connectedTo: function (o) { return o.youtubeChannelTitle; }, privacy: true },
    facebook: { name: 'Facebook', connectedTo: function (o) { return o.facebookPageName; }, privacy: false },
  };

  // ===================== Reordering outputs =====================
  // Drag the grip (mouse or touch), or focus it and use the arrow keys.

  function outputOrder() {
    return Array.prototype.map.call(detailOutputsList.querySelectorAll(':scope > [data-sort-id]'), function (el) {
      return el.dataset.sortId;
    });
  }

  function saveOutputOrder() {
    api('/api/channels/' + currentChannelId + '/output-order', { method: 'PATCH', body: JSON.stringify({ order: outputOrder() }) })
      .catch(function (err) { showAlert(err.message); refreshChannelDetail(); });
  }

  function wireOutputReordering() {
    var startOrder = null;

    detailOutputsList.addEventListener('pointerdown', function (e) {
      var handle = e.target.closest('.drag-handle');
      if (!handle || e.button > 0) return;
      e.preventDefault();
      draggingOutput = handle.closest('[data-sort-id]');
      startOrder = outputOrder().join();
      draggingOutput.classList.add('dragging');
      document.body.classList.add('is-dragging-output');
      handle.setPointerCapture(e.pointerId);
    });

    detailOutputsList.addEventListener('pointermove', function (e) {
      if (!draggingOutput) return;
      var others = Array.prototype.filter.call(detailOutputsList.querySelectorAll(':scope > [data-sort-id]'), function (el) {
        return el !== draggingOutput;
      });
      var before = null;
      for (var i = 0; i < others.length; i++) {
        var box = others[i].getBoundingClientRect();
        if (e.clientY < box.top + box.height / 2) { before = others[i]; break; }
      }
      if (draggingOutput.nextElementSibling !== before || (before === null && detailOutputsList.lastElementChild !== draggingOutput)) {
        detailOutputsList.insertBefore(draggingOutput, before);
      }
    });

    function endDrag() {
      if (!draggingOutput) return;
      draggingOutput.classList.remove('dragging');
      document.body.classList.remove('is-dragging-output');
      draggingOutput = null;
      if (outputOrder().join() !== startOrder) saveOutputOrder();
    }
    detailOutputsList.addEventListener('pointerup', endDrag);
    detailOutputsList.addEventListener('pointercancel', endDrag);

    detailOutputsList.addEventListener('keydown', function (e) {
      var handle = e.target.closest('.drag-handle');
      if (!handle || (e.key !== 'ArrowUp' && e.key !== 'ArrowDown')) return;
      e.preventDefault();
      var item = handle.closest('[data-sort-id]');
      var sibling = e.key === 'ArrowUp' ? item.previousElementSibling : item.nextElementSibling;
      if (!sibling) return;
      detailOutputsList.insertBefore(item, e.key === 'ArrowUp' ? sibling : sibling.nextElementSibling);
      handle.focus();
      saveOutputOrder();
    });
  }

  // "All sources" is on only when every switch in the list is on.
  function syncAllOutputsToggle() {
    var switches = detailOutputsList.querySelectorAll('input[type="checkbox"]');
    allOutputsToggle.checked = switches.length > 0 && Array.prototype.every.call(switches, function (s) { return s.checked; });
  }

  // Drag images in a gallery to reorder them. A press that moves less than
  // a few pixels is still a click (which picks the image).
  function wireGalleryReordering(galleryEl, routeSegment) {
    var drag = null;
    galleryEl.classList.add('gallery-sortable');

    galleryEl.addEventListener('pointerdown', function (e) {
      var item = e.target.closest('.gallery-item');
      if (!item || e.target.closest('button') || e.button > 0) return;
      drag = { item: item, x: e.clientX, y: e.clientY, moved: false, start: galleryOrder(galleryEl).join('|') };
    });

    galleryEl.addEventListener('pointermove', function (e) {
      if (!drag) return;
      if (!drag.moved) {
        if (Math.abs(e.clientX - drag.x) + Math.abs(e.clientY - drag.y) < 6) return;
        drag.moved = true;
        drag.item.classList.add('dragging');
        document.body.classList.add('is-dragging-output');
        galleryEl.setPointerCapture(e.pointerId);
      }
      var items = Array.prototype.slice.call(galleryEl.querySelectorAll('.gallery-item'));
      for (var i = 0; i < items.length; i++) {
        if (items[i] === drag.item) continue;
        var box = items[i].getBoundingClientRect();
        if (e.clientX >= box.left && e.clientX <= box.right && e.clientY >= box.top && e.clientY <= box.bottom) {
          var after = e.clientX > box.left + box.width / 2;
          galleryEl.insertBefore(drag.item, after ? items[i].nextSibling : items[i]);
          break;
        }
      }
    });

    function end() {
      if (!drag) return;
      var d = drag;
      drag = null;
      if (!d.moved) return;
      d.item.classList.remove('dragging');
      document.body.classList.remove('is-dragging-output');
      // Swallow the click that follows the drop, so it doesn't pick the image.
      galleryEl.addEventListener('click', function (ev) { ev.stopPropagation(); ev.preventDefault(); }, { capture: true, once: true });
      setTimeout(function () { galleryEl.dispatchEvent(new Event('click')); }, 0);
      var order = galleryOrder(galleryEl);
      if (order.join('|') === d.start) return;
      api('/api/channels/' + currentChannelId + '/' + routeSegment + '/order', { method: 'PATCH', body: JSON.stringify({ order: order }) })
        .catch(function (err) { showAlert(err.message); refreshChannelDetail(); });
    }
    galleryEl.addEventListener('pointerup', end);
    galleryEl.addEventListener('pointercancel', end);
  }

  function galleryOrder(galleryEl) {
    return Array.prototype.map.call(galleryEl.querySelectorAll('.gallery-item'), function (el) { return el.dataset.filename; });
  }

  // ===================== Stream health, Viewers, Last stream =====================
  // Under the player and outputs. While live: Stream health (what the server
  // is receiving from the encoder) and a Viewers graph. While offline: a
  // summary of the last stream. See streamHealth.js and streamSessions.js.

  var detailBottom = document.getElementById('detail-bottom');
  var streamHealthPanel = document.getElementById('stream-health-panel');
  var viewerGraphPanel = document.getElementById('viewer-graph-panel');
  var lastStreamPanel = document.getElementById('last-stream-panel');
  var healthChip = document.getElementById('health-chip');
  var healthMessage = document.getElementById('health-message');
  var healthStats = document.getElementById('health-stats');
  var healthSpark = document.getElementById('health-spark');
  var healthSparkRange = document.getElementById('health-spark-range');
  var viewerGraph = document.getElementById('viewer-graph');
  var viewerGraphLegend = document.getElementById('viewer-graph-legend');
  var lastStreamWhen = document.getElementById('last-stream-when');
  var lastStreamFigures = document.getElementById('last-stream-figures');
  var lastStreamGraph = document.getElementById('last-stream-graph');
  var lastStreamLegend = document.getElementById('last-stream-legend');
  var lastStreamEmpty = document.getElementById('last-stream-empty');
  var lastStreamBody = lastStreamPanel.querySelector('.last-stream-body');

  var bottomState = null; // 'live' or 'offline', with the channel it's for
  var bitrateHistory = [];
  var lastSession = null;
  var bottomPollCount = 0;
  var BITRATE_WINDOW_MS = 5 * 60 * 1000;
  var SERIES_COLOURS = { 'Your website': '--series-website', 'Public Link': '--series-public-link', YouTube: '--series-youtube', Facebook: '--series-facebook', 'Audio player': '--series-audio' };

  function cssVar(name) {
    return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  }

  function formatSpan(ms) {
    var mins = Math.floor(ms / 60000);
    if (mins < 1) return Math.max(0, Math.round(ms / 1000)) + 's';
    var h = Math.floor(mins / 60);
    return h ? h + 'h ' + String(mins % 60).padStart(2, '0') + 'm' : mins + 'm';
  }

  function formatClock(date) {
    return date.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
  }

  function formatNumber(n) {
    return Number(n).toLocaleString('en-GB');
  }

  function svgEl(name, attrs) {
    var el = document.createElementNS('http://www.w3.org/2000/svg', name);
    Object.keys(attrs || {}).forEach(function (k) { el.setAttribute(k, attrs[k]); });
    return el;
  }

  function fillFigures(dl, figures) {
    dl.innerHTML = '';
    figures.forEach(function (f) {
      var div = document.createElement('div');
      var dt = document.createElement('dt');
      dt.textContent = f.label;
      var dd = document.createElement('dd');
      if (f.id) dd.id = f.id;
      dd.textContent = f.value;
      if (f.note) {
        var small = document.createElement('small');
        small.textContent = f.note;
        dd.appendChild(small);
      }
      div.appendChild(dt);
      div.appendChild(dd);
      dl.appendChild(div);
    });
  }

  // Called whenever the channel's live state is known (page load and every
  // 5s poll). Switches between the live and offline boxes, and loads fresh
  // data when it changes.
  function renderBottomPanels(isLive) {
    var state = (isLive ? 'live:' : 'offline:') + currentChannelId;
    detailBottom.classList.remove('hidden');
    streamHealthPanel.classList.toggle('hidden', !isLive);
    viewerGraphPanel.classList.toggle('hidden', !isLive);
    lastStreamPanel.classList.toggle('hidden', isLive);
    if (state === bottomState) return;
    bottomState = state;
    bottomPollCount = 0;
    bitrateHistory = [];
    lastSession = null;
    viewerGraph.innerHTML = '';
    viewerGraphLegend.innerHTML = '';
    if (isLive) {
      healthChip.textContent = '';
      healthChip.className = 'health-chip';
      healthStats.innerHTML = '';
      healthMessage.classList.add('hidden');
      healthSpark.innerHTML = '';
      healthSparkRange.textContent = '';
      pollStreamHealth();
    }
    loadStreamSession();
  }

  // From pollLiveStatus, every 5s: health each time, the session (graph or
  // summary) every 15s while live and every minute while offline.
  function pollBottomPanels(isLive) {
    bottomPollCount += 1;
    if (isLive) {
      pollStreamHealth();
      if (bottomPollCount % 3 === 0) loadStreamSession();
    } else if (bottomPollCount % 12 === 0) {
      loadStreamSession();
    }
  }

  function pollStreamHealth() {
    var channelId = currentChannelId;
    fetch('/api/channels/' + channelId + '/health', { cache: 'no-store' })
      .then(function (r) { return r.json().then(function (body) { return { ok: r.ok, body: body }; }); })
      .then(function (res) {
        if (channelId !== currentChannelId) return;
        renderStreamHealth(res.ok ? res.body : { error: res.body.error });
      })
      .catch(function () { if (channelId === currentChannelId) renderStreamHealth({ error: 'Couldn\'t reach the server.' }); });
  }

  function setHealth(level, chipText, message) {
    healthChip.className = 'health-chip ' + level;
    healthChip.textContent = chipText;
    healthMessage.classList.toggle('hidden', !message);
    healthMessage.classList.toggle('bad', level === 'bad');
    healthMessage.textContent = message || '';
  }

  function renderStreamHealth(h) {
    if (h.error) {
      setHealth('warn', 'Unknown', h.error);
      return;
    }
    if (!h.connected) {
      liveStartedAt = null;
      setHealth('bad', 'No signal', 'The server isn\'t receiving anything from your encoder right now.');
      healthStats.innerHTML = '';
      return;
    }

    var now = Date.now();
    // "Live for" counts up every second between the 5-second checks. Small
    // differences between checks are ignored so it never ticks backwards;
    // a reconnect (a big jump) resets it.
    var started = h.uptimeMs != null ? now - h.uptimeMs : null;
    if (started == null || liveStartedAt == null || Math.abs(started - liveStartedAt) > 3000) liveStartedAt = started;
    bitrateHistory.push({ t: now, kbps: h.bitrateKbps || 0 });
    bitrateHistory = bitrateHistory.filter(function (p) { return now - p.t <= BITRATE_WINDOW_MS; });

    // Compared with its own recent average, since a "good" bitrate depends
    // on the OBS settings.
    var earlier = bitrateHistory.slice(0, -1);
    var average = earlier.length ? earlier.reduce(function (s, p) { return s + p.kbps; }, 0) / earlier.length : 0;
    if (!h.bitrateKbps) {
      setHealth('bad', 'No data', 'Nothing is arriving from your encoder. Check OBS is still streaming and its internet connection is working.');
    } else if (earlier.length >= 6 && h.bitrateKbps < average * 0.6) {
      setHealth('warn', 'Dropping', 'The bitrate has fallen well below its usual level. Check the internet connection where you\'re streaming from.');
    } else {
      setHealth('good', 'Good', '');
    }

    var figures = [
      { label: 'Bitrate', value: formatNumber(h.bitrateKbps || 0) + ' kbps',
        note: h.videoKbps != null ? 'Video ' + formatNumber(h.videoKbps) + ', audio ' + formatNumber(h.audioKbps || 0) : '' },
      { label: 'Live for', value: h.uptimeMs != null ? formatUptime(h.uptimeMs) : '-', id: 'health-uptime' },
    ];
    if (h.width && h.height) {
      figures.push({ label: 'Resolution', value: h.width + ' × ' + h.height,
        note: [h.videoCodec, h.videoProfile].filter(Boolean).join(' ') });
    }
    if (h.fps) figures.push({ label: 'Frame rate', value: Math.round(h.fps) + ' fps' });
    if (h.audioCodec) {
      var audioNote = [];
      if (h.sampleRate) audioNote.push(Math.round(h.sampleRate / 100) / 10 + ' kHz');
      if (h.audioChannels) audioNote.push(h.audioChannels === 1 ? 'mono' : h.audioChannels === 2 ? 'stereo' : h.audioChannels + ' channels');
      figures.push({ label: 'Audio', value: h.audioCodec, note: audioNote.join(', ') });
    }
    // The smaller version, when the channel accepts one.
    if (h.low) {
      figures.push(h.low.connected
        ? { label: 'Smaller version', value: h.low.width && h.low.height ? h.low.width + ' × ' + h.low.height : 'Arriving',
            note: formatNumber(h.low.bitrateKbps || 0) + ' kbps. Slow connections get this one.' }
        : { label: 'Smaller version', value: 'Not arriving', note: 'Viewers all get the main stream. Start the second output in OBS.' });
    }
    fillFigures(healthStats, figures);
    drawBitrateSpark();
  }

  // Like formatSpan, but with seconds: 42s, 10m 05s, 1h 02m 05s.
  function formatUptime(ms) {
    var secs = Math.max(0, Math.floor(ms / 1000));
    var h = Math.floor(secs / 3600);
    var m = Math.floor((secs % 3600) / 60);
    var s = String(secs % 60).padStart(2, '0');
    if (h) return h + 'h ' + String(m).padStart(2, '0') + 'm ' + s + 's';
    if (m) return m + 'm ' + s + 's';
    return (secs % 60) + 's';
  }

  var liveStartedAt = null;
  setInterval(function () {
    var el = document.getElementById('health-uptime');
    if (!el || liveStartedAt == null || streamHealthPanel.classList.contains('hidden')) return;
    el.textContent = formatUptime(Date.now() - liveStartedAt);
  }, 1000);

  function drawBitrateSpark() {
    healthSpark.innerHTML = '';
    if (bitrateHistory.length < 2) {
      healthSparkRange.textContent = 'Filling in…';
      return;
    }
    var values = bitrateHistory.map(function (p) { return p.kbps; });
    var max = Math.max.apply(null, values) || 1;
    var min = Math.min.apply(null, values);
    var t0 = bitrateHistory[0].t;
    var span = Math.max(1, bitrateHistory[bitrateHistory.length - 1].t - t0);
    healthSpark.setAttribute('viewBox', '0 0 100 48');
    var pts = bitrateHistory.map(function (p) {
      return [((p.t - t0) / span) * 100, 46 - (p.kbps / max) * 42];
    });
    var line = pts.map(function (p, i) { return (i ? 'L' : 'M') + p[0].toFixed(2) + ' ' + p[1].toFixed(2); }).join(' ');
    healthSpark.appendChild(svgEl('path', { class: 'area', d: line + ' L100 48 L0 48 Z' }));
    healthSpark.appendChild(svgEl('path', { class: 'line', d: line }));
    healthSparkRange.textContent = formatNumber(min) + ' to ' + formatNumber(max) + ' kbps';
  }

  function loadStreamSession() {
    var channelId = currentChannelId;
    fetch('/api/channels/' + channelId + '/stream-session', { cache: 'no-store' })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (data) {
        if (!data || channelId !== currentChannelId) return;
        lastSession = data.session;
        if (bottomState === 'live:' + channelId) renderLiveGraph();
        else renderLastStream();
      })
      .catch(function () {});
  }

  var viewerGraphUpdateBtn = document.getElementById('viewer-graph-update-btn');
  viewerGraphUpdateBtn.addEventListener('click', function () {
    var channelId = currentChannelId;
    viewerGraphUpdateBtn.disabled = true;
    api('/api/channels/' + channelId + '/stream-session/sample', { method: 'POST' })
      .then(function (data) {
        if (channelId !== currentChannelId) return;
        lastSession = data.session;
        renderLiveGraph();
        pollViewerCount();
      })
      .catch(function (err) { showAlert(err.message); })
      .then(function () { viewerGraphUpdateBtn.disabled = false; });
  });

  function renderLiveGraph() {
    drawViewerGraph(viewerGraph, viewerGraphLegend, lastSession, true);
  }

  // The summary of the most recent stream (or an empty state before the
  // first one).
  function renderLastStream() {
    var s = lastSession;
    lastStreamEmpty.classList.toggle('hidden', !!s);
    lastStreamBody.classList.toggle('hidden', !s);
    lastStreamWhen.classList.toggle('hidden', !s);
    if (!s) return;

    var start = new Date(s.startedAt);
    var end = s.endedAt ? new Date(s.endedAt) : new Date();
    lastStreamWhen.textContent = start.toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long' })
      + ', ' + formatClock(start) + ' to ' + formatClock(end)
      + (s.title ? ' · ' + s.title : '');

    // Most watching at once, across every source together.
    var peakTotal = 0;
    s.samples.forEach(function (sample) {
      var total = Object.keys(sample.c).reduce(function (sum, id) { return sum + (sample.c[id] || 0); }, 0);
      peakTotal = Math.max(peakTotal, total);
    });

    var figures = [
      { label: 'Length', value: formatSpan(s.durationMs) },
      { label: 'Most watching at once', value: formatNumber(peakTotal), note: 'All sources together' },
      { label: 'Website views', value: formatNumber(s.websiteViews), note: 'Your website and Public Link' },
    ];
    if (s.audioListens) figures.push({ label: 'Audio listens', value: formatNumber(s.audioListens), note: 'The audio player' });
    s.platforms.forEach(function (p) {
      figures.push({
        label: p.name + ' views',
        value: p.views != null ? formatNumber(p.views) : p.problem ? 'Not available' : 'Counting…',
        note: p.views != null ? 'Keeps updating for 5 weeks'
          : p.problem ? p.name + ' said: ' + p.problem
          : 'Arrives about 10 minutes after the stream ends',
      });
    });
    fillFigures(lastStreamFigures, figures);
    drawViewerGraph(lastStreamGraph, lastStreamLegend, s, false);
  }

  // One line per source over the course of the stream. Live, the legend
  // shows how many are watching now; afterwards, each source's peak.
  function drawViewerGraph(container, legend, session, live) {
    container.innerHTML = '';
    legend.innerHTML = '';
    if (!session) return;

    var samples = session.samples || [];
    var series = session.sources.map(function (src) {
      var points = [];
      samples.forEach(function (sample) {
        if (sample.c[src.id] != null) points.push({ t: new Date(sample.t).getTime(), v: sample.c[src.id] });
      });
      return { id: src.id, name: src.name, peak: src.peak, points: points, colour: cssVar(SERIES_COLOURS[src.name] || '--slate') };
    }).filter(function (s) { return s.points.length; });

    series.forEach(function (s) {
      var item = document.createElement('span');
      var swatch = document.createElement('i');
      swatch.style.background = s.colour;
      var value = document.createElement('b');
      value.textContent = live ? s.points[s.points.length - 1].v : (s.peak != null ? s.peak : 0);
      item.appendChild(swatch);
      item.appendChild(document.createTextNode(s.name + (live ? ' now ' : ' peak ')));
      item.appendChild(value);
      legend.appendChild(item);
    });

    if (samples.length < 2) {
      var empty = document.createElement('div');
      empty.className = 'viewer-graph-empty';
      empty.textContent = live ? 'The graph fills in as the stream goes on. It updates every minute.' : 'This stream was too short for a graph.';
      container.appendChild(empty);
      return;
    }

    var W = container.clientWidth;
    var H = container.clientHeight;
    if (!W || !H) return;
    var pad = { left: 34, right: 10, top: 8, bottom: 22 };
    var t0 = new Date(session.startedAt).getTime();
    var t1 = live ? Date.now() : (session.endedAt ? new Date(session.endedAt).getTime() : new Date(samples[samples.length - 1].t).getTime());
    t1 = Math.max(t1, t0 + 5 * 60 * 1000);

    var maxV = 0;
    series.forEach(function (s) { s.points.forEach(function (p) { maxV = Math.max(maxV, p.v); }); });
    var step = maxV <= 4 ? 1 : Math.ceil(maxV / 4 / (maxV > 40 ? 10 : maxV > 20 ? 5 : 1)) * (maxV > 40 ? 10 : maxV > 20 ? 5 : 1);
    var yMax = Math.max(4, Math.ceil(maxV / step) * step);

    var x = function (t) { return pad.left + ((t - t0) / (t1 - t0)) * (W - pad.left - pad.right); };
    var y = function (v) { return pad.top + (1 - v / yMax) * (H - pad.top - pad.bottom); };

    var svg = svgEl('svg', { viewBox: '0 0 ' + W + ' ' + H, role: 'img', 'aria-label': 'Viewers over the stream, by source' });
    for (var v = 0; v <= yMax; v += step) {
      svg.appendChild(svgEl('line', { class: 'grid', x1: pad.left, x2: W - pad.right, y1: y(v), y2: y(v) }));
      var label = svgEl('text', { class: 'axis', x: pad.left - 8, y: y(v) + 4, 'text-anchor': 'end' });
      label.textContent = v;
      svg.appendChild(label);
    }

    // Time labels at a round interval, about one per 110px.
    var spanMin = (t1 - t0) / 60000;
    var intervals = [5, 10, 15, 30, 60, 120, 240];
    var wanted = Math.max(1, Math.floor((W - pad.left - pad.right) / 110));
    var every = intervals.find(function (m) { return spanMin / m <= wanted; }) || 480;
    var firstTick = Math.ceil(t0 / (every * 60000)) * every * 60000;
    for (var t = firstTick; t <= t1; t += every * 60000) {
      var tick = svgEl('text', { class: 'axis', x: x(t), y: H - 4, 'text-anchor': 'middle' });
      tick.textContent = formatClock(new Date(t));
      svg.appendChild(tick);
    }

    series.forEach(function (s) {
      var d = s.points.map(function (p, i) { return (i ? 'L' : 'M') + x(p.t).toFixed(1) + ' ' + y(p.v).toFixed(1); }).join(' ');
      svg.appendChild(svgEl('path', { class: 'series', d: d, stroke: s.colour }));
      var last = s.points[s.points.length - 1];
      svg.appendChild(svgEl('circle', { class: 'end-dot', cx: x(last.t), cy: y(last.v), r: 4, fill: s.colour }));
    });
    container.appendChild(svg);
  }

  if (window.ResizeObserver) {
    var graphObserver = new ResizeObserver(function () {
      if (!lastSession) return;
      if (!viewerGraphPanel.classList.contains('hidden')) renderLiveGraph();
      if (!lastStreamPanel.classList.contains('hidden')) drawViewerGraph(lastStreamGraph, lastStreamLegend, lastSession, false);
    });
    graphObserver.observe(viewerGraph);
    graphObserver.observe(lastStreamGraph);
  }

  function viewerPillEl() {
    var pill = document.createElement('span');
    pill.className = 'viewer-pill hidden';
    return pill;
  }

  // Replaces a <select>'s browser dropdown with one styled like the rest of
  // the app. The <select> stays (hidden) as the source of truth: picking an
  // option sets its value and fires 'change' as usual.
  // options.field: styled like the app's text boxes, for a form field (the
  // Stats channel picker) rather than a toolbar button.
  function enhanceSelect(select, options) {
    var wrap = document.createElement('div');
    wrap.className = 'app-select' + (options && options.field ? ' app-select-field' : '');
    select.parentNode.insertBefore(wrap, select);
    wrap.appendChild(select);
    select.classList.add('app-select-native');

    var btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'secondary app-select-btn';
    btn.setAttribute('aria-haspopup', 'listbox');
    btn.setAttribute('aria-expanded', 'false');
    if (select.getAttribute('aria-label')) btn.setAttribute('aria-label', select.getAttribute('aria-label'));
    var label = document.createElement('span');
    var caret = document.createElement('span');
    caret.className = 'help-menu-caret';
    caret.setAttribute('aria-hidden', 'true');
    caret.textContent = '\u25BE';
    btn.appendChild(label);
    btn.appendChild(caret);
    wrap.appendChild(btn);

    var panel = document.createElement('div');
    panel.className = 'help-menu-panel app-select-panel hidden';
    panel.setAttribute('role', 'listbox');
    wrap.appendChild(panel);

    function syncLabel() {
      var opt = select.options[select.selectedIndex];
      label.textContent = opt ? opt.textContent : '';
    }
    function close(focusBtn) {
      panel.classList.add('hidden');
      wrap.classList.remove('app-select-open');
      btn.setAttribute('aria-expanded', 'false');
      if (focusBtn) btn.focus();
    }
    function open() {
      panel.innerHTML = '';
      Array.prototype.forEach.call(select.options, function (opt) {
        var item = document.createElement('button');
        item.type = 'button';
        item.className = 'app-select-option';
        item.setAttribute('role', 'option');
        item.setAttribute('aria-selected', String(opt.value === select.value));
        item.innerHTML = '<span class="app-select-tick" aria-hidden="true">\u2713</span>';
        item.appendChild(document.createTextNode(opt.textContent));
        item.addEventListener('click', function () {
          var changed = select.value !== opt.value;
          select.value = opt.value;
          syncLabel();
          close(true);
          if (changed) select.dispatchEvent(new Event('change'));
        });
        panel.appendChild(item);
      });
      panel.classList.remove('hidden');
      wrap.classList.add('app-select-open');
      btn.setAttribute('aria-expanded', 'true');
      (panel.querySelector('[aria-selected="true"]') || panel.firstChild).focus();
    }

    btn.addEventListener('click', function () {
      if (panel.classList.contains('hidden')) open(); else close(false);
    });
    wrap.addEventListener('keydown', function (e) {
      if (panel.classList.contains('hidden')) {
        if (e.target === btn && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) { e.preventDefault(); open(); }
        return;
      }
      var items = Array.prototype.slice.call(panel.children);
      var i = items.indexOf(document.activeElement);
      if (e.key === 'Escape') { e.preventDefault(); close(true); }
      else if (e.key === 'ArrowDown') { e.preventDefault(); items[Math.min(items.length - 1, i + 1)].focus(); }
      else if (e.key === 'ArrowUp') { e.preventDefault(); items[Math.max(0, i - 1)].focus(); }
      else if (e.key === 'Tab') close(false);
    });
    document.addEventListener('click', function (e) {
      if (!wrap.contains(e.target) && !panel.classList.contains('hidden')) close(false);
    });
    select.addEventListener('change', syncLabel);
    // For code that refills the options or sets the value directly.
    select.syncAppSelect = syncLabel;
    syncLabel();
    return wrap;
  }

  function renderPlatformOutput(channel, output) {
    var platform = PLATFORM_OUTPUTS[output.type];
    var node = youtubeOutputRowTemplate.content.firstElementChild.cloneNode(true);
    node.dataset.platformOutputId = output.id;
    node.dataset.viewerOutputId = output.id;
    node.dataset.sortId = output.id;
    node.querySelector('.output-name').textContent = platform.name;
    node.querySelector('.output-name').appendChild(viewerPillEl());
    node.querySelector('.youtube-output-channel').textContent = platform.connectedTo(output) || 'Connected';

    function save(body, onError) {
      return api('/api/channels/' + channel.id + '/outputs/' + output.id, { method: 'PATCH', body: JSON.stringify(body) })
        .then(refreshChannelDetail)
        .catch(function (err) { showAlert(err.message); onError(); });
    }

    var privacy = node.querySelector('.youtube-privacy-select');
    if (!platform.privacy) privacy.remove();
    privacy.value = output.privacyStatus || 'public';
    privacy.addEventListener('change', function () {
      save({ privacyStatus: privacy.value }, function () {
        privacy.value = output.privacyStatus || 'public';
        privacy.dispatchEvent(new Event('change'));
      });
    });
    if (platform.privacy) enhanceSelect(privacy);

    var toggle = node.querySelector('.output-toggle');
    toggle.checked = !!output.enabled;
    toggle.addEventListener('change', function () {
      save({ enabled: toggle.checked }, function () { toggle.checked = !toggle.checked; });
    });

    // Only two things are shown: the watch link while live (on the same
    // line as the connected account), and errors (on their own line).
    var status = node.querySelector('.youtube-output-status');
    var lastStatus = output.lastStatus;
    var liveUrl = lastStatus && lastStatus.url && output.session ? lastStatus.url : null;
    if (lastStatus && lastStatus.ok && liveUrl) {
      var connected = node.querySelector('.youtube-output-channel');
      var watch = document.createElement('a');
      watch.href = liveUrl;
      watch.target = '_blank';
      watch.rel = 'noopener';
      watch.textContent = 'Watch on ' + platform.name;
      connected.appendChild(document.createTextNode(' | Live on ' + platform.name + ' - '));
      connected.appendChild(watch);
    } else if (lastStatus && !lastStatus.ok) {
      status.classList.remove('hidden');
      status.classList.toggle('error', !lastStatus.ok);
      status.classList.toggle('hint', lastStatus.ok);
      if (lastStatus.ok) {
        status.textContent = 'Live on ' + platform.name;
      } else {
        var when = new Date(lastStatus.at).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
        status.textContent = lastStatus.message + ' (' + when + ')';
      }
      if (liveUrl) {
        var link = document.createElement('a');
        link.href = liveUrl;
        link.target = '_blank';
        link.rel = 'noopener';
        link.textContent = 'Watch on ' + platform.name;
        status.appendChild(document.createTextNode(' - '));
        status.appendChild(link);
      }
    }

    node.querySelector('.output-delete-btn').addEventListener('click', function () {
      confirmDialog({
        title: 'Remove the ' + platform.name + ' output?',
        message: (platform.connectedTo(output) || platform.name) + ' will be disconnected from this channel.',
        confirmText: 'Remove', danger: true,
      }).then(function (ok) {
        if (!ok) return;
        api('/api/channels/' + channel.id + '/outputs/' + output.id, { method: 'DELETE' })
          .then(refreshChannelDetail)
          .catch(function (err) { showAlert(err.message); });
      });
    });
    return node;
  }

  // YouTube/Facebook statuses change by themselves while going live, so the
  // 5s poll re-renders just those rows (unless one is being interacted with).
  function refreshPlatformOutputs() {
    if (draggingOutput || !detailOutputsList.querySelector('[data-platform-output-id]')) return;
    var channelId = currentChannelId;
    api('/api/channels/' + channelId).then(function (channel) {
      if (channelId !== currentChannelId) return;
      (channel.outputs || []).forEach(function (output) {
        if (!PLATFORM_OUTPUTS[output.type]) return;
        var existing = detailOutputsList.querySelector('[data-platform-output-id="' + output.id + '"]');
        if (!existing || existing.contains(document.activeElement)) return;
        existing.replaceWith(renderPlatformOutput(channel, output));
      });
      applyViewerPills();
    }).catch(function () {});
  }

  function renderChannelDetail(channel) {
    detailName.textContent = channel.name;
    document.title = channel.name + ' · RTMP Web Player';

    var rtmpUrl = 'rtmp://' + config.rtmpHost + ':' + config.rtmpPort + '/live';
    detailRtmpUrl.value = rtmpUrl;
    detailStreamKey.value = channel.streamKey;
    // The smaller version's key: the stream key plus -low (see lowVersion.js).
    detailLowRow.classList.toggle('hidden', channel.lowVersion !== true);
    detailLowKey.value = channel.streamKey + '-low';

    detailEmbedCode.value =
      '<iframe src="' + embedOrigin() + '/embed/' + channel.id + '" ' +
      'style="width:100%;aspect-ratio:16/9;border:0;" ' +
      'allow="autoplay *; fullscreen *" allowfullscreen loading="lazy"></iframe>';
    document.getElementById('detail-audio-embed-code').value =
      '<iframe src="' + embedOrigin() + '/embed/' + channel.id + '/audio" ' +
      'style="width:100%;height:80px;border:0;" allow="autoplay *" loading="lazy"></iframe>';
    // The audio player's code only once it's been added as an output.
    document.getElementById('audio-embed-section').classList.toggle('hidden',
      !(channel.outputs || []).some(function (o) { return o.type === 'audio'; }));

    updatePreviewState(channel.isLive, channel.id, channel.publishing);

    currentChannelMetadata = { title: channel.title || '', description: channel.description || '' };
    // Titles switched off in Settings: no Edit button (and no prompt).
    editMetadataBtn.classList.toggle('hidden', channel.showTitles === false);

    var tokensMode = channel.websiteMode === 'tokens';
    currentChannelData = channel;
    detailWebsiteMode.value = tokensMode ? 'tokens' : 'html';
    detailWebsiteMode.syncAppSelect();
    // Without the Signed Tokens feature (admin panel), HTML is the only
    // choice, so the picker is hidden - unless the channel already uses it.
    detailWebsiteMode.parentNode.classList.toggle('hidden', !accountFeatures.signedTokens && !tokensMode);
    websiteHtmlBtn.classList.toggle('hidden', tokensMode);
    detailWebsiteToggle.checked = channel.embedEnabled !== false;
    detailWebsiteHint.textContent = channel.embedEnabled === false
      ? 'Off. The player on your website shows as offline, even while you\'re streaming. You can still watch here.'
      : tokensMode
        ? 'Only members with a token from your club site can watch. See Signed Tokens at the top.'
        : 'Click Website HTML for the code to paste into your website.';

    var outputs = channel.outputs || [];
    if (websiteOutputRow.parentNode) websiteOutputRow.parentNode.removeChild(websiteOutputRow);
    detailOutputsList.innerHTML = '';
    addOutputTypePublicLinkBtn.disabled = outputs.some(function (o) { return o.type === 'public-link'; });
    addOutputTypeAudioBtn.disabled = outputs.some(function (o) { return o.type === 'audio'; });
    // Signed Tokens: no Public Link, so nothing gets round the tokens.
    addOutputTypePublicLinkBtn.classList.toggle('hidden', tokensMode || !accountFeatures.publicLink);
    addOutputTypeYoutubeBtn.classList.toggle('hidden', !config.youtubeEnabled || !accountFeatures.youtube);
    addOutputTypeFacebookBtn.classList.toggle('hidden', !config.facebookEnabled || !accountFeatures.facebook);
    // Saved order first (see /output-order); anything not in it yet, such
    // as a newly added output, goes at the end. Your website starts on top.
    var savedOrder = (channel.outputOrder || []).slice();
    var items = [{ id: 'website' }].concat(outputs);
    function rank(item) {
      var i = savedOrder.indexOf(item.id);
      return i === -1 ? savedOrder.length + items.indexOf(item) : i;
    }
    items.sort(function (x, y) { return rank(x) - rank(y); });
    items.forEach(function (output) {
      if (output.id === 'website') {
        detailOutputsList.appendChild(websiteOutputRow);
        return;
      }
      if (PLATFORM_OUTPUTS[output.type]) {
        detailOutputsList.appendChild(renderPlatformOutput(channel, output));
        return;
      }
      var isPublicLink = output.type === 'public-link';
      if (isPublicLink && tokensMode) return;
      // The audio player: the stream's sound only, on your website, following
      // the same HTML or Signed Tokens choice as the video.
      var isAudio = output.type === 'audio';
      // Never rendered as visible text (screen shares, screenshots) - the
      // token in this URL is a real access-control secret now, same trust
      // level as a stream key, so it only ever leaves via the Copy button.
      var publicLinkUrl = embedOrigin() + '/watch/' + channel.id + '/' + output.token;
      var node = outputRowTemplate.content.firstElementChild.cloneNode(true);
      node.dataset.sortId = output.id;
      node.querySelector('.output-name').textContent = isPublicLink ? 'Public Link' : isAudio ? 'Audio player' : output.name;
      if (isPublicLink) {
        node.dataset.viewerOutputId = output.id;
        node.querySelector('.output-name').appendChild(viewerPillEl());
      }
      if (isAudio) {
        var audioPill = viewerPillEl();
        audioPill.setAttribute('data-audio-pill', '');
        node.querySelector('.output-name').appendChild(audioPill);
      }
      // The code font is for RTMP addresses; these lines are sentences.
      node.querySelector('.output-url').classList.toggle('output-url-text', isPublicLink || isAudio);
      node.querySelector('.output-url').textContent = isPublicLink
        ? 'Anyone with the link can watch. Click Copy link to share it.'
        : isAudio
          ? (tokensMode
            ? 'Sound only. On your club site, use /embed/' + channel.id + '/audio?token=TOKEN with the same token as the video.'
            : 'Sound only. Click Website HTML for its code.')
          : output.rtmpUrl;

      var toggle = node.querySelector('.output-toggle');
      toggle.checked = !!output.enabled;
      toggle.addEventListener('change', function () {
        api('/api/channels/' + channel.id + '/outputs/' + output.id, {
          method: 'PATCH',
          body: JSON.stringify({ enabled: toggle.checked }),
        })
          .then(refreshChannelDetail)
          .catch(function (err) {
            showAlert(err.message);
            toggle.checked = !toggle.checked;
          });
      });

      var editBtn = node.querySelector('.output-edit-btn');
      if (!isPublicLink && !isAudio) {
        editBtn.classList.remove('hidden');
        editBtn.addEventListener('click', function () {
          editingOutputId = output.id;
          editOutputName.value = output.name;
          editOutputRtmpUrl.value = output.rtmpUrl;
          editOutputStreamKey.value = output.streamKey;
          editOutputModalBackdrop.classList.remove('hidden');
        });
      }

      var copyBtn = node.querySelector('.output-copy-btn');
      if (isPublicLink) {
        copyBtn.classList.remove('hidden');
        copyBtn.addEventListener('click', function () {
          navigator.clipboard.writeText(publicLinkUrl).then(function () {
            var original = copyBtn.textContent;
            copyBtn.textContent = 'Copied!';
            copyBtn.classList.add('copied');
            setTimeout(function () {
              copyBtn.textContent = original;
              copyBtn.classList.remove('copied');
            }, 1500);
          });
        });
      }

      node.querySelector('.output-delete-btn').addEventListener('click', function () {
        confirmDialog(isPublicLink
          ? { title: 'Remove the Public Link?', message: 'The current link will stop working.', confirmText: 'Remove', danger: true }
          : isAudio
          ? { title: 'Remove the audio player?', message: 'Audio players already on your website will show as not live.', confirmText: 'Remove', danger: true }
          : { title: 'Remove this output?', message: 'The stream will stop being sent to "' + output.name + '".', confirmText: 'Remove', danger: true }
        ).then(function (ok) {
          if (!ok) return;
          api('/api/channels/' + channel.id + '/outputs/' + output.id, { method: 'DELETE' })
            .then(refreshChannelDetail)
            .catch(function (err) { showAlert(err.message); });
        });
      });

      detailOutputsList.appendChild(node);
    });
    applyViewerPills();
    allOutputsRow.classList.toggle('hidden', outputs.length < 1);
    syncAllOutputsToggle();

    renderGallery(detailCoverGallery, channel, 'coverImages', 'activeCoverImage', 'covers', 'coverImageNames');
    renderGallery(detailThumbGallery, channel, 'liveThumbnails', 'activeLiveThumbnail', 'live-thumbnails', 'liveThumbnailNames');
    fitDetailExtras();
  }

  function wireDetailEventListeners() {
    if (detailListenersWired) return;
    detailListenersWired = true;

    wireCopyButtons(detailView);

    wireOutputReordering();
    wireGalleryReordering(detailThumbGallery, 'live-thumbnails');

    detailOutputsList.addEventListener('change', function (e) {
      if (e.target.type === 'checkbox') syncAllOutputsToggle();
    });
    allOutputsToggle.addEventListener('change', function () {
      var enabled = allOutputsToggle.checked;
      detailOutputsList.querySelectorAll('input[type="checkbox"]').forEach(function (s) { s.checked = enabled; });
      api('/api/channels/' + currentChannelId + '/all-outputs', { method: 'PATCH', body: JSON.stringify({ enabled: enabled }) })
        .then(refreshChannelDetail)
        .catch(function (err) { showAlert(err.message); refreshChannelDetail(); });
    });

    websiteHtmlBtn.addEventListener('click', function () {
      websiteHtmlModalBackdrop.classList.remove('hidden');
    });
    websiteHtmlCloseBtn.addEventListener('click', function () {
      websiteHtmlModalBackdrop.classList.add('hidden');
    });
    websiteHtmlModalBackdrop.addEventListener('click', function (e) {
      if (e.target === websiteHtmlModalBackdrop) websiteHtmlModalBackdrop.classList.add('hidden');
    });
    wireCopyButtons(websiteHtmlModalBackdrop);

    thumbPickerSkipBtn.addEventListener('click', function () {
      dismissThumbPopup(currentChannelId);
    });

    thumbPickerUploadInput.addEventListener('change', function (e) {
      uploadThumbFromPopup(e.target.files[0]);
    });

    document.getElementById('settings-delete-channel-btn').addEventListener('click', function () {
      confirmDialog({
        title: 'Delete "' + detailName.textContent + '"?',
        message: 'The channel, its outputs and its settings are deleted. This can\'t be undone.',
        confirmText: 'Delete channel', danger: true,
      }).then(function (ok) {
        if (!ok) return;
        api('/api/channels/' + currentChannelId, { method: 'DELETE' })
          .then(function () {
            channelSettingsBackdrop.classList.add('hidden');
            window.location.hash = '#/';
          })
          .catch(function (err) { showAlert(err.message); });
      });
    });

    detailLowRevealBtn.addEventListener('click', function () {
      var revealed = detailLowKey.type === 'text';
      detailLowKey.type = revealed ? 'password' : 'text';
      detailLowRevealBtn.textContent = revealed ? 'Show' : 'Hide';
    });

    detailRevealBtn.addEventListener('click', function () {
      var revealed = detailStreamKey.type === 'text';
      detailStreamKey.type = revealed ? 'password' : 'text';
      detailRevealBtn.textContent = revealed ? 'Show' : 'Hide';
    });

    detailRegenBtn.addEventListener('click', function () {
      confirmDialog({
        title: 'Make a new stream key?',
        message: 'Anything streaming with the old key right now will be cut off, and your encoder will need the new one.',
        confirmText: 'Make new key', danger: true,
      }).then(function (ok) {
        if (!ok) return;
        api('/api/channels/' + currentChannelId + '/regenerate-key', { method: 'POST' })
          .then(refreshChannelDetail)
          .catch(function (err) { showAlert(err.message); });
      });
    });

    detailWebsiteMode.addEventListener('change', function () {
      var toTokens = detailWebsiteMode.value === 'tokens';
      confirmDialog(toTokens
        ? { title: 'Switch to Signed Tokens?', message: 'The embed code stops showing the stream, and only members with a token from your club site can watch. The Public Link is hidden.', confirmText: 'Switch to Signed Tokens' }
        : { title: 'Switch back to HTML?', message: 'Anyone can watch through the embed code again, and tokens stop being needed.', confirmText: 'Switch to HTML' }
      ).then(function (ok) {
        if (!ok) {
          detailWebsiteMode.value = toTokens ? 'html' : 'tokens';
          detailWebsiteMode.syncAppSelect();
          return;
        }
        api('/api/channels/' + currentChannelId + '/website-settings', {
          method: 'PATCH',
          body: JSON.stringify({ websiteMode: detailWebsiteMode.value }),
        })
          .then(function () { refreshTokensButton(); return refreshChannelDetail(); })
          .catch(function (err) { showAlert(err.message); refreshChannelDetail(); });
      });
    });

    detailWebsiteToggle.addEventListener('change', function () {
      var switchingOn = detailWebsiteToggle.checked;
      (switchingOn ? Promise.resolve(true) : confirmDialog({
        title: 'Switch off the player on your website?',
        message: 'Visitors will see it as offline, even while you\'re streaming, until you switch it back on.',
        confirmText: 'Switch off',
      })).then(function (ok) {
        if (!ok) { detailWebsiteToggle.checked = true; return; }
        api('/api/channels/' + currentChannelId + '/website-settings', {
          method: 'PATCH',
          body: JSON.stringify({ embedEnabled: switchingOn }),
        })
          .then(refreshChannelDetail)
          .catch(function (err) {
            showAlert(err.message);
            detailWebsiteToggle.checked = !switchingOn;
          });
      });
    });


    channelSettingsBtn.addEventListener('click', openChannelSettings);
    document.getElementById('channel-settings-cancel-btn').addEventListener('click', function () {
      channelSettingsBackdrop.classList.add('hidden');
    });
    channelSettingsBackdrop.addEventListener('click', function (e) {
      if (e.target === channelSettingsBackdrop) channelSettingsBackdrop.classList.add('hidden');
    });
    settingsCountryAdd.addEventListener('change', function () {
      var code = settingsCountryAdd.value;
      if (code && settingsCountries.indexOf(code) === -1) settingsCountries.push(code);
      settingsCountryAdd.value = '';
      settingsCountryAdd.syncAppSelect();
      renderCountryChips();
    });
    document.getElementById('channel-settings-save-btn').addEventListener('click', function () {
      var newName = settingsChannelName.value.trim();
      if (!newName) {
        showAlert('The channel needs a name.');
        return;
      }
      var renamed = newName !== detailName.textContent
        ? api('/api/channels/' + currentChannelId, { method: 'PATCH', body: JSON.stringify({ name: newName }) })
        : Promise.resolve();
      renamed.then(function () { return api('/api/channels/' + currentChannelId + '/settings', {
        method: 'PATCH',
        body: JSON.stringify({
          blockedCountries: settingsCountries,
          countryMessage: settingsCountryMessage.value,
          watermarkCorner: settingsWatermarkCorner.checked,
          watermarkStrength: settingsWatermarkStrength.value,
          watermarkCode: settingsWatermarkCode.checked,
          promptTitles: settingsPromptTitles.checked,
          promptThumbnail: settingsPromptThumbnail.checked,
          quoteTitles: settingsQuoteTitles.checked,
          showTitles: settingsShowTitles.checked,
          showLiveBadge: settingsLiveBadge.checked,
          lowVersion: settingsLowVersion.checked,
        }),
      }); })
        .then(function () {
          channelSettingsBackdrop.classList.add('hidden');
          return refreshChannelDetail();
        })
        .catch(function (err) { showAlert(err.message); });
    });

    editMetadataBtn.addEventListener('click', function () {
      openMetadataModal(null);
    });
    metadataCancelBtn.addEventListener('click', function () {
      closeMetadataModal(null);
    });
    // No closing on a click outside it: a stray click would lose what's
    // been typed. Keep current / Cancel or Save close it.

    imageRenameCancelBtn.addEventListener('click', closeImageRenameModal);
    imageRenameModalBackdrop.addEventListener('click', function (e) {
      if (e.target === imageRenameModalBackdrop) closeImageRenameModal();
    });
    imageRenameInput.addEventListener('keydown', function (e) {
      if (e.key === 'Enter') imageRenameSaveBtn.click();
      if (e.key === 'Escape') closeImageRenameModal();
    });
    imageRenameSaveBtn.addEventListener('click', function () {
      if (!imageRenameTarget) return;
      var routeSegment = imageRenameTarget.routeSegment;
      var filename = imageRenameTarget.filename;
      api('/api/channels/' + currentChannelId + '/' + routeSegment + '/' + encodeURIComponent(filename) + '/name', {
        method: 'POST',
        body: JSON.stringify({ name: imageRenameInput.value }),
      })
        .then(function () {
          closeImageRenameModal();
          return refreshChannelDetail();
        })
        .catch(function (err) { showAlert(err.message); });
    });

    function closeEditOutputModal() {
      editOutputModalBackdrop.classList.add('hidden');
      editOutputForm.reset();
      editingOutputId = null;
    }
    editOutputCancelBtn.addEventListener('click', closeEditOutputModal);
    editOutputModalBackdrop.addEventListener('click', function (e) {
      if (e.target === editOutputModalBackdrop) closeEditOutputModal();
    });
    editOutputForm.addEventListener('submit', function (e) {
      e.preventDefault();
      api('/api/channels/' + currentChannelId + '/outputs/' + editingOutputId, {
        method: 'PATCH',
        body: JSON.stringify({
          name: editOutputName.value,
          rtmpUrl: editOutputRtmpUrl.value,
          streamKey: editOutputStreamKey.value,
        }),
      })
        .then(function () {
          closeEditOutputModal();
          return refreshChannelDetail();
        })
        .catch(function (err) { showAlert(err.message); });
    });
    metadataSaveBtn.addEventListener('click', function () {
      api('/api/channels/' + currentChannelId + '/metadata', {
        method: 'PATCH',
        body: JSON.stringify({
          title: metadataTitleInput.value,
          description: metadataDescriptionInput.value,
        }),
      })
        .then(function () {
          return refreshChannelDetail();
        })
        .then(function (channel) {
          closeMetadataModal(channel);
        })
        .catch(function (err) { showAlert(err.message); });
    });

    var addOutputBackBtn = document.getElementById('add-output-back-btn');

    // Back to the list of output types (from the Custom RTMP form).
    function showAddOutputTypes() {
      addOutputRtmpForm.reset();
      addOutputRtmpForm.classList.add('hidden');
      addOutputBackBtn.classList.add('hidden');
      addOutputTypeRow.classList.remove('hidden');
    }

    function closeAddOutputModal() {
      addOutputModalBackdrop.classList.add('hidden');
      showAddOutputTypes();
    }
    addOutputBackBtn.addEventListener('click', showAddOutputTypes);

    addOutputBtn.addEventListener('click', function () {
      addOutputModalBackdrop.classList.remove('hidden');
    });
    addOutputCancelBtn.addEventListener('click', closeAddOutputModal);
    addOutputModalBackdrop.addEventListener('click', function (e) {
      if (e.target === addOutputModalBackdrop) closeAddOutputModal();
    });
    addOutputTypeRtmpBtn.addEventListener('click', function () {
      addOutputTypeRow.classList.add('hidden');
      addOutputRtmpForm.classList.remove('hidden');
      addOutputBackBtn.classList.remove('hidden');
      document.getElementById('new-output-name').focus();
    });
    addOutputTypeFacebookBtn.addEventListener('click', function () {
      // Off to Facebook's sign-in; it comes back to this channel page.
      window.location.href = '/api/facebook/connect?channelId=' + encodeURIComponent(currentChannelId);
    });
    facebookPageCancelBtn.addEventListener('click', function () {
      facebookPageModalBackdrop.classList.add('hidden');
    });
    addOutputTypeYoutubeBtn.addEventListener('click', function () {
      // Off to Google's sign-in; it comes back to this channel page.
      window.location.href = '/api/youtube/connect?channelId=' + encodeURIComponent(currentChannelId);
    });
    addOutputTypeAudioBtn.addEventListener('click', function () {
      api('/api/channels/' + currentChannelId + '/outputs', {
        method: 'POST',
        body: JSON.stringify({ type: 'audio' }),
      })
        .then(function () {
          closeAddOutputModal();
          return refreshChannelDetail();
        })
        .catch(function (err) { showAlert(err.message); });
    });
    addOutputTypePublicLinkBtn.addEventListener('click', function () {
      api('/api/channels/' + currentChannelId + '/outputs', {
        method: 'POST',
        body: JSON.stringify({ type: 'public-link' }),
      })
        .then(function () {
          closeAddOutputModal();
          return refreshChannelDetail();
        })
        .catch(function (err) { showAlert(err.message); });
    });
    addOutputRtmpForm.addEventListener('submit', function (e) {
      e.preventDefault();
      api('/api/channels/' + currentChannelId + '/outputs', {
        method: 'POST',
        body: JSON.stringify({
          name: newOutputName.value,
          rtmpUrl: newOutputRtmpUrl.value,
          streamKey: newOutputStreamKey.value,
        }),
      })
        .then(function () {
          closeAddOutputModal();
          return refreshChannelDetail();
        })
        .catch(function (err) { showAlert(err.message); });
    });

    // Upload buttons open their hidden file picker.
    document.addEventListener('click', function (e) {
      var btn = e.target.closest('[data-file-input]');
      if (btn) document.getElementById(btn.dataset.fileInput).click();
    });

    detailCoverUploadInput.addEventListener('change', function (e) {
      uploadGalleryImage('covers', e.target.files[0], detailCoverUploadInput);
    });
    detailThumbUploadInput.addEventListener('change', function (e) {
      uploadGalleryImage('live-thumbnails', e.target.files[0], detailThumbUploadInput);
    });
  }

  // ===================== Auth =====================

  function enterDashboard() {
    dashboardView.classList.remove('hidden');
    api('/api/config').then(function (cfg) {
      config = cfg;
      refreshTokensButton();
      route();
    });
  }

  // ===================== Channel settings =====================

  // Every two-letter region code; names come from the browser.
  var COUNTRY_CODES = ('AD AE AF AG AI AL AM AO AQ AR AS AT AU AW AX AZ BA BB BD BE BF BG BH BI BJ BL BM BN BO BQ BR BS BT BV BW BY BZ ' +
    'CA CC CD CF CG CH CI CK CL CM CN CO CR CU CV CW CX CY CZ DE DJ DK DM DO DZ EC EE EG EH ER ES ET FI FJ FK FM FO FR ' +
    'GA GB GD GE GF GG GH GI GL GM GN GP GQ GR GS GT GU GW GY HK HM HN HR HT HU ID IE IL IM IN IO IQ IR IS IT JE JM JO JP ' +
    'KE KG KH KI KM KN KP KR KW KY KZ LA LB LC LI LK LR LS LT LU LV LY MA MC MD ME MF MG MH MK ML MM MN MO MP MQ MR MS MT MU MV MW MX MY MZ ' +
    'NA NC NE NF NG NI NL NO NP NR NU NZ OM PA PE PF PG PH PK PL PM PN PR PS PT PW PY QA RE RO RS RU RW ' +
    'SA SB SC SD SE SG SH SI SJ SK SL SM SN SO SR SS ST SV SX SY SZ TC TD TF TG TH TJ TK TL TM TN TO TR TT TV TW TZ ' +
    'UA UG UM US UY UZ VA VC VE VG VI VN VU WF WS YE YT ZA ZM ZW').split(' ');
  var regionNames = window.Intl && Intl.DisplayNames ? new Intl.DisplayNames(['en-GB'], { type: 'region' }) : null;
  function countryName(code) {
    var name = regionNames ? regionNames.of(code) : code;
    return code === 'GB' ? 'United Kingdom (with the Isle of Man, Jersey and Guernsey)' : name;
  }
  (function fillCountryOptions() {
    COUNTRY_CODES.map(function (code) { return { code: code, name: countryName(code) }; })
      .sort(function (a, b) {
        // The UK first: it's the one most often blocked here.
        if (a.code === 'GB') return -1;
        if (b.code === 'GB') return 1;
        return a.name.localeCompare(b.name);
      })
      .forEach(function (c) {
        var opt = document.createElement('option');
        opt.value = c.code;
        opt.textContent = c.name;
        settingsCountryAdd.appendChild(opt);
      });
    enhanceSelect(settingsCountryAdd, { field: true });
    enhanceSelect(settingsWatermarkStrength);
  })();

  function renderCountryChips() {
    settingsCountryChips.innerHTML = '';
    settingsCountries.forEach(function (code) {
      var chip = document.createElement('span');
      chip.className = 'country-chip';
      chip.appendChild(document.createTextNode(code === 'GB' ? 'United Kingdom (+ IM, JE, GG)' : countryName(code)));
      var remove = document.createElement('button');
      remove.type = 'button';
      remove.setAttribute('aria-label', 'Remove ' + countryName(code));
      remove.textContent = '×';
      remove.addEventListener('click', function () {
        settingsCountries = settingsCountries.filter(function (c) { return c !== code; });
        renderCountryChips();
      });
      chip.appendChild(remove);
      settingsCountryChips.appendChild(chip);
    });
  }

  function openChannelSettings() {
    var c = currentChannelData || {};
    settingsChannelName.value = c.name || detailName.textContent;
    settingsCountries = (c.blockedCountries || []).slice();
    renderCountryChips();
    settingsCountryMessage.value = c.countryMessage || 'This stream isn\'t available in your country.';
    var tokensMode = c.websiteMode === 'tokens';
    settingsWatermarkCorner.checked = !!c.watermarkCorner;
    settingsWatermarkStrength.value = c.watermarkStrength || 'standard';
    settingsWatermarkStrength.syncAppSelect();
    settingsWatermarkCode.checked = !!c.watermarkCode;
    // On unless switched off.
    settingsPromptTitles.checked = c.promptTitles !== false;
    settingsPromptThumbnail.checked = c.promptThumbnail !== false;
    settingsQuoteTitles.checked = c.quoteTitles !== false;
    settingsShowTitles.checked = c.showTitles !== false;
    syncTitleSettings();
    settingsLiveBadge.checked = c.showLiveBadge !== false;
    settingsLowVersion.checked = c.lowVersion === true;
    var watermarkSection = settingsWatermarkCorner.closest('.settings-section');
    watermarkSection.classList.toggle('disabled', !tokensMode);
    document.getElementById('settings-watermark-note').textContent = tokensMode
      ? 'Mark the video with each member\'s viewer ID, so a leaked recording can be traced. Members can\'t turn them off.'
      : 'Only for Signed Tokens channels, which know who each viewer is. Switch Your website to Signed Tokens to use them.';
    channelSettingsBackdrop.classList.remove('hidden');
  }

  // ===================== Signed Tokens =====================

  function refreshTokensButton() {
    api('/api/account/signed-tokens/status')
      .then(function (data) { tokensMenu.classList.toggle('hidden', !data.enabled); })
      .catch(function () {});
  }

  var tokensChannelList = document.getElementById('tokens-channel-list');
  var tokensChannelEmpty = document.getElementById('tokens-channel-empty');
  var tokensSecretStatus = document.getElementById('tokens-secret-status');
  var tokensSecretBtn = document.getElementById('tokens-secret-btn');
  var tokensSecretLive = document.getElementById('tokens-secret-live');
  var tokensSecretDeleteBtn = document.getElementById('tokens-secret-delete-btn');
  var tokensDomainsInput = document.getElementById('tokens-domains-input');
  var tokensSiteUrlInput = document.getElementById('tokens-site-url-input');
  var tokensRefusalInput = document.getElementById('tokens-refusal-input');
  var tokensSettingsStatus = document.getElementById('tokens-settings-status');
  var tokensSecretBackdrop = document.getElementById('tokens-secret-modal-backdrop');
  var tokensSecretValue = document.getElementById('tokens-secret-value');
  var tokensHasSecret = false;
  wireCopyButtons(tokensView);
  wireCopyButtons(tokensSecretBackdrop);

  function formatWhen(iso) {
    return new Date(iso).toLocaleString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
  }

  var testTokenChannel = document.getElementById('test-token-channel');
  var testTokenBtn = document.getElementById('test-token-btn');
  var testTokenStatus = document.getElementById('test-token-status');
  testTokenBtn.addEventListener('click', function () {
    var player = document.getElementById('test-token-player').value;
    testTokenBtn.disabled = true;
    api('/api/account/signed-tokens/test-token', {
      method: 'POST',
      body: JSON.stringify({ channelId: testTokenChannel.value, media: document.getElementById('test-token-media').value }),
    }).then(function (data) {
      var frame = document.createElement('iframe');
      frame.className = player;
      frame.allow = 'autoplay *; fullscreen *';
      frame.allowFullscreen = true;
      frame.title = 'Test player';
      frame.src = embedOrigin() + '/embed/' + encodeURIComponent(testTokenChannel.value) + (player === 'audio' ? '/audio' : '') + '?token=' + data.token;
      var box = document.getElementById('test-token-frame');
      box.innerHTML = '';
      box.appendChild(frame);
      document.getElementById('test-token-value').value = data.token;
      document.getElementById('test-token-result').classList.remove('hidden');
      var notes = [];
      if (data.media !== player) notes.push('This token is for the ' + data.media + ', so the ' + player + ' player should refuse it.');
      if (player === 'audio' && !data.audioOn) notes.push('This channel has no Audio player output switched on, so the bar says Not live.');
      if (!data.isLive) notes.push('The channel isn\'t live, so the player waits for it.');
      testTokenStatus.textContent = notes.join(' ');
    }).catch(function (err) { showAlert(err.message); })
      .then(function () { testTokenBtn.disabled = false; });
  });

  // ---- Live events (Signed Tokens → Club site) ----
  var eventsAddressInput = document.getElementById('events-address-input');
  var eventsAddressCurrent = document.getElementById('events-address-current');
  var eventsStatus = document.getElementById('events-status');
  var eventsTestBtn = document.getElementById('events-test-btn');
  var eventsRemoveBtn = document.getElementById('events-remove-btn');

  var EVENT_STATES = { delivered: 'Delivered', waiting: 'Trying again', failed: 'Not delivered' };
  function eventResultText(e) {
    var base = EVENT_STATES[e.state] || e.state;
    if (!e.result) return base;
    return base + (/^\d+$/.test(e.result) ? ' (' + e.result + ')' : ': ' + e.result);
  }

  function renderEvents(data) {
    var has = !!data.address;
    eventsAddressCurrent.textContent = has ? 'Sending to ' + data.address : 'Not sending events.';
    eventsAddressInput.value = '';
    eventsAddressInput.placeholder = has ? 'A new address, to change it' : 'For example: https://clubtv.example.com/api/stream-events';
    eventsTestBtn.classList.toggle('hidden', !has);
    eventsRemoveBtn.classList.toggle('hidden', !has);
    var list = document.getElementById('events-list');
    list.innerHTML = '';
    (data.events || []).forEach(function (e) {
      var tr = document.createElement('tr');
      [new Date(e.at).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', second: '2-digit' }), e.problem ? e.type + ' (' + e.problem + ')' : e.type, eventResultText(e), String(e.tries)].forEach(function (text) {
        var td = document.createElement('td');
        td.textContent = text;
        tr.appendChild(td);
      });
      list.appendChild(tr);
    });
    document.getElementById('events-list-wrap').classList.toggle('hidden', !(data.events || []).length);
  }

  function loadEvents() {
    return api('/api/account/signed-tokens/events').then(renderEvents).catch(function () {});
  }

  function saveEventsAddress(address) {
    eventsStatus.textContent = 'Saving…';
    return api('/api/account/signed-tokens/events/address', { method: 'PUT', body: JSON.stringify({ address: address }) })
      .then(function () { eventsStatus.textContent = address ? 'Saved.' : 'Stopped.'; return loadEvents(); })
      .catch(function (err) { eventsStatus.textContent = ''; showAlert(err.message); });
  }

  document.getElementById('events-save-btn').addEventListener('click', function () {
    var address = eventsAddressInput.value.trim();
    if (!address) { showAlert('Type the address to send events to.'); return; }
    saveEventsAddress(address);
  });
  eventsRemoveBtn.addEventListener('click', function () {
    confirmDialog({ title: 'Stop sending events?', message: 'The club site won\'t be told about the stream any more. Events still waiting aren\'t sent.', confirmText: 'Stop sending', danger: true }).then(function (yes) {
      if (yes) saveEventsAddress('');
    });
  });
  eventsTestBtn.addEventListener('click', function () {
    eventsStatus.textContent = 'Sending…';
    eventsTestBtn.disabled = true;
    api('/api/account/signed-tokens/events/test', { method: 'POST' })
      .then(function (r) {
        eventsStatus.textContent = r.ok ? 'Delivered: the club site answered ' + r.status + '.'
          : r.status != null ? 'Not delivered: the club site answered ' + r.status + '.'
            : 'Not delivered: ' + r.error + '.';
        return loadEvents();
      })
      .catch(function (err) { eventsStatus.textContent = ''; showAlert(err.message); })
      .finally(function () { eventsTestBtn.disabled = false; });
  });

  function loadTokensPage() {
    loadEvents();
    return api('/api/account/signed-tokens').then(function (data) {
      tokensChannelList.innerHTML = '';
      tokensChannelEmpty.classList.toggle('hidden', data.channels.length > 0);
      data.channels.forEach(function (c) {
        var row = document.createElement('div');
        row.className = 'tokens-channel-row';
        var info = document.createElement('div');
        info.className = 'output-info';
        var name = document.createElement('span');
        name.className = 'output-name';
        name.textContent = c.name;
        var id = document.createElement('code');
        id.id = 'tokens-channel-id-' + c.id;
        id.textContent = c.id;
        info.appendChild(name);
        info.appendChild(id);
        var copy = document.createElement('button');
        copy.type = 'button';
        copy.className = 'secondary';
        copy.textContent = 'Copy ID';
        copy.addEventListener('click', function () {
          navigator.clipboard.writeText(c.id).then(function () {
            copy.textContent = 'Copied!';
            setTimeout(function () { copy.textContent = 'Copy ID'; }, 1500);
          });
        });
        row.appendChild(info);
        row.appendChild(copy);
        tokensChannelList.appendChild(row);
      });

      var s = data.settings;
      tokensHasSecret = s.hasSecret;
      tokensSecretStatus.textContent = s.hasSecret
        ? 'Made on ' + formatWhen(s.secretCreatedAt) + '.'
        : 'No secret yet. Make one, then give it to the club site\'s developer.';
      tokensSecretBtn.textContent = s.hasSecret ? 'Make a new secret' : 'Create secret';
      tokensSecretBtn.className = s.hasSecret ? 'secondary' : '';
      // A new secret is fine mid-match (the old one keeps working); deleting isn't.
      tokensSecretBtn.disabled = false;
      var previous = document.getElementById('tokens-previous');
      previous.classList.toggle('hidden', !s.previousSecretUntil);
      document.getElementById('tokens-previous-text').textContent = s.previousSecretUntil
        ? 'The old secret keeps working until ' + formatWhen(s.previousSecretUntil) + ', so the club site has time to switch over.'
        : '';
      tokensSecretDeleteBtn.classList.toggle('hidden', !s.hasSecret);
      tokensSecretDeleteBtn.disabled = !!data.liveChannel;
      tokensSecretLive.classList.toggle('hidden', !data.liveChannel);
      tokensSecretLive.textContent = data.liveChannel
        ? data.liveChannel.name + ' is ' + (data.liveChannel.isLive ? 'live' : 'starting') + ', so the secret can\'t be deleted until it has finished.'
        : '';

      // Try a test token: the channel list.
      var previousTest = testTokenChannel.value;
      testTokenChannel.innerHTML = '';
      data.channels.forEach(function (c) {
        var o = document.createElement('option');
        o.value = c.id;
        o.textContent = c.name;
        testTokenChannel.appendChild(o);
      });
      if (previousTest) testTokenChannel.value = previousTest;
      testTokenBtn.disabled = !data.channels.length || !s.hasSecret;
      testTokenStatus.textContent = !data.channels.length ? 'No Signed Tokens channels yet.'
        : !s.hasSecret ? 'Create a signing secret first.' : '';

      tokensDomainsInput.value = s.domains.join(', ');
      document.getElementById('tokens-domains-warning').classList.toggle('hidden', s.domains.length > 0);
      tokensSiteUrlInput.value = s.siteUrl;
      tokensRefusalInput.value = s.refusalMessage;
    }).catch(function (err) { showAlert(err.message); });
  }

  // ---- Documentation page ----

  // Fills in this account's own values (player address, channel IDs) so the
  // samples can be copied as they are.
  // ===================== Signed Tokens: Find the viewer =====================
  // Reads the invisible code (see /watermark-code.js) from stills of a
  // recording. The stills stay in the browser: the server only supplies the
  // channel's viewers and their code numbers.

  var findChannel = document.getElementById('find-channel');
  var findFrom = document.getElementById('find-from');
  var findTo = document.getElementById('find-to');
  var findDrop = document.getElementById('find-drop');
  var findFiles = document.getElementById('find-files');
  var findThumbs = document.getElementById('find-thumbs');
  var findStatus = document.getElementById('find-status');
  var findBtn = document.getElementById('find-btn');
  var findClearBtn = document.getElementById('find-clear-btn');
  var findResult = document.getElementById('find-result');
  var findResultTitle = document.getElementById('find-result-title');
  var findResultText = document.getElementById('find-result-text');
  var findResultPlays = document.getElementById('find-result-plays');
  var findCorner = document.getElementById('find-corner');
  var findCornerCanvas = document.getElementById('find-corner-canvas');
  // Each { canvas (the still, full size), label }.
  var findStills = [];
  var findBusy = false;
  var FIND_CLIP_FRAMES = 12;

  function isoDate(d) {
    return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
  }

  // ===================== Signed Tokens: viewing records =====================

  var viewingChannel = document.getElementById('viewing-channel');
  var viewingViewer = document.getElementById('viewing-viewer');
  var viewingBtn = document.getElementById('viewing-btn');
  var viewingStatus = document.getElementById('viewing-status');
  var viewingResult = document.getElementById('viewing-result');
  var viewingResultTitle = document.getElementById('viewing-result-title');
  var viewingResultText = document.getElementById('viewing-result-text');
  var viewingMatches = document.getElementById('viewing-matches');
  var viewingDeleteBtn = document.getElementById('viewing-delete-btn');
  var viewingDeleteStatus = document.getElementById('viewing-delete-status');
  var viewingKeep = document.getElementById('viewing-keep');
  var viewingKeepBtn = document.getElementById('viewing-keep-btn');
  var viewingKeepStatus = document.getElementById('viewing-keep-status');
  var viewingShown = null;
  var viewingSummaries = document.getElementById('viewing-summaries');
  var viewingSummaryStatus = document.getElementById('viewing-summary-status');

  var END_REASONS = {
    closed: 'Closed the page',
    other_device: 'Opened on another device',
    expired: 'Token ran out',
    stream_ended: 'Broadcast finished',
    error: 'Playback failed',
    lost_contact: 'Lost contact',
  };

  function loadViewingRecords() {
    viewingKeepStatus.textContent = '';
    return api('/api/account/signed-tokens').then(function (data) {
      var previous = viewingChannel.value;
      viewingChannel.innerHTML = '';
      data.channels.forEach(function (c) {
        var o = document.createElement('option');
        o.value = c.id;
        o.textContent = c.name;
        viewingChannel.appendChild(o);
      });
      if (previous) viewingChannel.value = previous;
      viewingBtn.disabled = !data.channels.length;
      viewingStatus.textContent = data.channels.length ? '' : 'No Signed Tokens channels yet.';
      viewingKeep.value = String(data.settings.viewingKeepMonths || 24);
      return loadMatchSummaries();
    }).catch(function (err) { viewingStatus.textContent = err.message; });
  }

  function loadMatchSummaries() {
    viewingSummaries.innerHTML = '';
    if (!viewingChannel.value) { viewingSummaryStatus.textContent = ''; return null; }
    viewingSummaryStatus.textContent = 'Loading…';
    return api('/api/account/signed-tokens/viewing/matches?channelId=' + encodeURIComponent(viewingChannel.value))
      .then(function (data) {
        viewingSummaryStatus.textContent = data.matches.length ? '' : 'No viewing records on this channel yet.';
        data.matches.forEach(function (m) { viewingSummaries.appendChild(renderMatchSummary(m)); });
      })
      .catch(function (err) { viewingSummaryStatus.textContent = err.message; });
  }

  function countsText(counts, labels) {
    var keys = Object.keys(counts);
    if (!keys.length) return 'none';
    return keys.sort(function (a, b) { return counts[b] - counts[a]; })
      .map(function (k) { return counts[k] + ' ' + (labels && labels[k] ? labels[k].toLowerCase() : k); }).join(', ');
  }

  function broadcastText(b) {
    if (!b) return 'Broadcast: not recorded while this was open.';
    return 'Broadcast: live ' + viewingTime(b.started_at, true) + ', '
      + (b.ended_at ? 'finished ' + viewingTime(b.ended_at) : 'still live')
      + (b.gaps.length
        ? '. Stream dropped: ' + b.gaps.map(function (g) { return viewingTime(g.from) + ' to ' + viewingTime(g.to); }).join(', ')
        : '. No drops.');
  }

  function renderMatchSummary(m) {
    var wrap = document.createElement('div');
    wrap.className = 'viewing-match';
    var h = document.createElement('h4');
    h.textContent = m.match || 'Match';
    if (m.match_id) {
      var id = document.createElement('span');
      id.className = 'hint viewing-match-id';
      id.textContent = 'match_id ' + m.match_id;
      h.appendChild(id);
    }
    wrap.appendChild(h);
    var b = document.createElement('p');
    b.className = 'hint';
    b.textContent = broadcastText(m.broadcast);
    wrap.appendChild(b);
    var facts = document.createElement('ul');
    facts.className = 'viewing-summary-facts';
    [
      m.viewers + (m.viewers === 1 ? ' member, ' : ' members, ') + m.sessions + (m.sessions === 1 ? ' session' : ' sessions')
        + (m.played_seconds_median != null ? '. Typical time playing: ' + viewingDuration(m.played_seconds_median) : '') + '.',
      m.never_played ? m.never_played + (m.never_played === 1 ? ' member never got it playing.' : ' members never got it playing.') : 'Every member got it playing.',
      m.viewers_with_freezes
        ? m.viewers_with_freezes + (m.viewers_with_freezes === 1 ? ' member' : ' members') + ' had freezes: ' + m.stall_count + ' in all, ' + viewingDuration(m.stall_seconds) + '.'
        : 'No freezes.',
      'Errors: ' + countsText(m.errors) + '.',
      'Sessions ended: ' + countsText(m.end_reasons, Object.assign({ open: 'Still open' }, END_REASONS)) + '.',
    ].forEach(function (t) { var li = document.createElement('li'); li.textContent = t; facts.appendChild(li); });
    wrap.appendChild(facts);
    if (m.worst_affected.length) {
      var scroll = document.createElement('div');
      scroll.className = 'stats-table-scroll';
      var table = document.createElement('table');
      table.className = 'stats-table';
      table.innerHTML = '<caption class="hint">Worst affected</caption><thead><tr><th>Viewer ID</th><th>Sessions</th><th>Played</th><th>Freezes</th><th>Errors</th></tr></thead>';
      var tbody = document.createElement('tbody');
      m.worst_affected.forEach(function (v) {
        var tr = document.createElement('tr');
        var td = document.createElement('td');
        var link = document.createElement('button');
        link.type = 'button';
        link.className = 'link-button';
        link.textContent = v.viewer;
        link.addEventListener('click', function () {
          viewingViewer.value = v.viewer;
          lookUpViewer();
          viewingResult.scrollIntoView({ behavior: 'smooth', block: 'start' });
        });
        td.appendChild(link);
        tr.appendChild(td);
        cell(tr, String(v.sessions));
        cell(tr, v.played_seconds ? viewingDuration(v.played_seconds) : 'Never played');
        cell(tr, v.stall_count ? v.stall_count + ', ' + viewingDuration(v.stall_seconds) : 'None');
        cell(tr, v.errors ? String(v.errors) : 'None');
        tbody.appendChild(tr);
      });
      table.appendChild(tbody);
      scroll.appendChild(table);
      wrap.appendChild(scroll);
    }
    return wrap;
  }

  viewingChannel.addEventListener('change', loadMatchSummaries);

  function viewingTime(iso, withDate) {
    if (!iso) return '–';
    var opts = { hour: '2-digit', minute: '2-digit', second: '2-digit', timeZone: 'Europe/London' };
    if (withDate) { opts.day = 'numeric'; opts.month = 'short'; opts.year = 'numeric'; }
    return new Date(iso).toLocaleString('en-GB', opts);
  }

  function viewingDuration(seconds) {
    if (seconds == null) return '–';
    var h = Math.floor(seconds / 3600), m = Math.floor((seconds % 3600) / 60), s = seconds % 60;
    if (h) return h + 'h ' + m + 'm';
    if (m) return m + 'm ' + s + 's';
    return s + 's';
  }

  function cell(row, text, title) {
    var td = document.createElement('td');
    td.textContent = text;
    if (title) td.title = title;
    row.appendChild(td);
  }

  function renderViewing(data) {
    viewingMatches.innerHTML = '';
    viewingResult.classList.remove('hidden');
    viewingDeleteStatus.textContent = '';
    viewingResultTitle.textContent = 'Viewer ' + data.viewer;
    var sessions = data.matches.reduce(function (n, m) { return n + m.sessions.length; }, 0);
    viewingResultText.textContent = (data.matches.length
      ? data.matches.length + (data.matches.length === 1 ? ' match, ' : ' matches, ') + sessions + (sessions === 1 ? ' session.' : ' sessions.')
      : 'No records on this channel.') + ' Recorded since ' + viewingTime(data.recorded_from, true).replace(/,? \d\d:\d\d:\d\d$/, '') + '.';
    data.matches.forEach(function (m) {
      var wrap = document.createElement('div');
      wrap.className = 'viewing-match';
      var h = document.createElement('h4');
      h.textContent = m.match || 'Match';
      if (m.match_id) {
        var id = document.createElement('span');
        id.className = 'hint viewing-match-id';
        id.textContent = 'match_id ' + m.match_id;
        h.appendChild(id);
      }
      wrap.appendChild(h);
      var b = document.createElement('p');
      b.className = 'hint';
      b.textContent = broadcastText(m.broadcast);
      wrap.appendChild(b);
      var scroll = document.createElement('div');
      scroll.className = 'stats-table-scroll';
      var table = document.createElement('table');
      table.className = 'stats-table';
      table.innerHTML = '<thead><tr><th>Opened</th><th>Player</th><th>Device</th><th>Played</th><th>Started in</th><th>Freezes</th><th>Errors</th><th>Ended</th><th title="How long the server saw this player fetching the stream">Server saw</th></tr></thead>';
      var tbody = document.createElement('tbody');
      m.sessions.forEach(function (s) {
        var tr = document.createElement('tr');
        cell(tr, viewingTime(s.opened_at), s.opened_at);
        cell(tr, s.media === 'audio' ? 'Audio' : 'Video');
        cell(tr, s.device || '–');
        cell(tr, s.played_seconds == null ? 'Not reported'
          : s.first_played_at ? viewingDuration(s.played_seconds) : 'Never played',
          s.first_played_at ? 'First ' + viewingTime(s.first_played_at) + ', last ' + viewingTime(s.last_played_at) : '');
        cell(tr, s.startup_seconds == null ? '–' : s.startup_seconds + 's');
        cell(tr, s.stall_count == null ? '–' : s.stall_count ? s.stall_count + ', ' + viewingDuration(s.stall_seconds) : 'None');
        cell(tr, s.errors == null ? '–' : s.errors.length ? s.errors.length + ' (' + s.errors.map(function (e) { return e.code; }).filter(function (c, i, a) { return a.indexOf(c) === i; }).join(', ') + ')' : 'None',
          s.errors && s.errors.length ? s.errors.map(function (e) { return viewingTime(e.at) + ' ' + e.code; }).join('\n') : '');
        cell(tr, s.end_reason ? END_REASONS[s.end_reason] || s.end_reason : 'Still open');
        cell(tr, s.server_seen_seconds == null ? '–' : viewingDuration(s.server_seen_seconds));
        tbody.appendChild(tr);
      });
      table.appendChild(tbody);
      scroll.appendChild(table);
      wrap.appendChild(scroll);
      viewingMatches.appendChild(wrap);
    });
  }

  function lookUpViewer() {
    var viewer = viewingViewer.value.trim();
    if (!viewer) { viewingStatus.textContent = 'Enter a viewer ID.'; return; }
    viewingStatus.textContent = 'Looking up…';
    viewingBtn.disabled = true;
    api('/api/account/signed-tokens/viewing?channelId=' + encodeURIComponent(viewingChannel.value) + '&viewer=' + encodeURIComponent(viewer))
      .then(function (data) {
        viewingShown = viewer;
        viewingStatus.textContent = '';
        renderViewing(data);
      })
      .catch(function (err) { viewingStatus.textContent = err.message; })
      .then(function () { viewingBtn.disabled = false; });
  }

  viewingBtn.addEventListener('click', lookUpViewer);
  viewingViewer.addEventListener('keydown', function (e) { if (e.key === 'Enter') lookUpViewer(); });

  viewingDeleteBtn.addEventListener('click', function () {
    var viewer = viewingShown;
    if (!viewer) return;
    confirmDialog({
      title: 'Delete everything held for viewer ' + viewer + '?',
      message: 'This deletes their viewing records and their Stats rows, on every channel. It can\'t be undone. Their token still works: to stop them watching, do that on the club site.',
      confirmText: 'Delete',
      danger: true,
    }).then(function (ok) {
      if (!ok) return;
      api('/api/account/signed-tokens/viewing', { method: 'DELETE', body: JSON.stringify({ viewer: viewer }) })
        .then(function (r) {
          renderViewing({ viewer: viewer, recorded_from: null, matches: [] });
          viewingResultText.textContent = 'Deleted ' + r.sessions + (r.sessions === 1 ? ' viewing record' : ' viewing records') + ' and ' + r.statsRows + (r.statsRows === 1 ? ' Stats row.' : ' Stats rows.');
        })
        .catch(function (err) { viewingDeleteStatus.textContent = err.message; });
    });
  });

  viewingKeepBtn.addEventListener('click', function () {
    viewingKeepStatus.textContent = 'Saving…';
    api('/api/account/signed-tokens/settings', { method: 'PATCH', body: JSON.stringify({ viewingKeepMonths: Number(viewingKeep.value) }) })
      .then(function (r) {
        viewingKeep.value = String(r.settings.viewingKeepMonths);
        viewingKeepStatus.textContent = 'Saved.';
      })
      .catch(function (err) { viewingKeepStatus.textContent = err.message; });
  });

  function loadFindViewer() {
    if (!findTo.value) {
      var today = new Date();
      findTo.value = isoDate(today);
      findFrom.value = isoDate(new Date(today.getTime() - 13 * 86400000));
    }
    return api('/api/account/signed-tokens').then(function (data) {
      var previous = findChannel.value;
      findChannel.innerHTML = '';
      data.channels.forEach(function (c) {
        var o = document.createElement('option');
        o.value = c.id;
        o.textContent = c.name;
        findChannel.appendChild(o);
      });
      if (previous) findChannel.value = previous;
      if (!data.channels.length) findStatus.textContent = 'No Signed Tokens channels yet.';
      updateFindButtons();
    });
  }

  function updateFindButtons() {
    findBtn.disabled = findBusy || !findStills.length || !findChannel.value;
    findClearBtn.classList.toggle('hidden', !findStills.length || findBusy);
  }

  function stillCanvas(source, width, height) {
    var c = document.createElement('canvas');
    c.width = width;
    c.height = height;
    c.getContext('2d').drawImage(source, 0, 0, width, height);
    return c;
  }

  function addStill(canvas, label) {
    findStills.push({ canvas: canvas, label: label });
    renderFindThumbs();
  }

  function renderFindThumbs() {
    findThumbs.innerHTML = '';
    findStills.forEach(function (still, i) {
      var box = document.createElement('div');
      box.className = 'find-thumb';
      var img = document.createElement('img');
      img.alt = '';
      img.src = stillCanvas(still.canvas, 256, Math.round(256 * still.canvas.height / still.canvas.width)).toDataURL('image/jpeg', 0.8);
      var remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'secondary';
      remove.textContent = '×';
      remove.setAttribute('aria-label', 'Remove this still');
      remove.addEventListener('click', function () {
        findStills.splice(i, 1);
        renderFindThumbs();
      });
      var label = document.createElement('small');
      label.textContent = still.label;
      box.appendChild(img);
      box.appendChild(remove);
      box.appendChild(label);
      findThumbs.appendChild(box);
    });
    updateFindButtons();
  }

  function addImageFile(file) {
    return new Promise(function (resolve) {
      var url = URL.createObjectURL(file);
      var img = new Image();
      img.onload = function () {
        addStill(stillCanvas(img, img.naturalWidth, img.naturalHeight), file.name);
        URL.revokeObjectURL(url);
        resolve(true);
      };
      img.onerror = function () { URL.revokeObjectURL(url); resolve(false); };
      img.src = url;
    });
  }

  // A clip: stills from evenly spaced moments through it.
  function addVideoFile(file) {
    return new Promise(function (resolve) {
      var url = URL.createObjectURL(file);
      var video = document.createElement('video');
      video.muted = true;
      video.preload = 'auto';
      var times = [];
      var added = 0;
      function finish(ok) { URL.revokeObjectURL(url); resolve(ok); }
      function next() {
        if (!times.length) return finish(added > 0);
        video.currentTime = times.shift();
      }
      video.onloadedmetadata = function () {
        if (!video.videoWidth || !isFinite(video.duration)) return finish(false);
        for (var i = 0; i < FIND_CLIP_FRAMES; i++) times.push(video.duration * (0.04 + 0.92 * i / (FIND_CLIP_FRAMES - 1)));
        next();
      };
      video.onseeked = function () {
        added++;
        addStill(stillCanvas(video, video.videoWidth, video.videoHeight), file.name + ' ' + Math.floor(video.currentTime / 60) + ':' + String(Math.floor(video.currentTime % 60)).padStart(2, '0'));
        next();
      };
      video.onerror = function () { finish(false); };
      video.src = url;
    });
  }

  function addFindFiles(files) {
    var list = Array.prototype.slice.call(files || []);
    if (!list.length) return;
    findStatus.textContent = 'Adding…';
    var failed = 0;
    list.reduce(function (chain, file) {
      return chain.then(function () {
        var adding = /^video\//.test(file.type) ? addVideoFile(file) : addImageFile(file);
        return adding.then(function (ok) { if (!ok) failed++; });
      });
    }, Promise.resolve()).then(function () {
      findStatus.textContent = failed ? failed + ' file' + (failed === 1 ? '' : 's') + " couldn't be opened here." : '';
    });
  }

  findFiles.addEventListener('change', function () {
    addFindFiles(findFiles.files);
    findFiles.value = '';
  });
  ['dragenter', 'dragover'].forEach(function (type) {
    findDrop.addEventListener(type, function (e) { e.preventDefault(); findDrop.classList.add('dragging'); });
  });
  ['dragleave', 'drop'].forEach(function (type) {
    findDrop.addEventListener(type, function () { findDrop.classList.remove('dragging'); });
  });
  findDrop.addEventListener('drop', function (e) {
    e.preventDefault();
    addFindFiles(e.dataTransfer && e.dataTransfer.files);
  });
  findChannel.addEventListener('change', updateFindButtons);
  findClearBtn.addEventListener('click', function () {
    findStills = [];
    renderFindThumbs();
    findResult.classList.add('hidden');
    findCorner.classList.add('hidden');
    findStatus.textContent = '';
  });

  // The top-right corner of a still, enlarged, with fine detail boosted, so
  // a faint corner mark shows up.
  function drawCornerCloseUp(source) {
    var sw = Math.round(source.width * 0.3);
    var sh = Math.round(source.height * 0.14);
    var scale = Math.max(1, Math.min(4, 720 / sw));
    var w = Math.round(sw * scale);
    var h = Math.round(sh * scale);
    findCornerCanvas.width = w;
    findCornerCanvas.height = h;
    var x = findCornerCanvas.getContext('2d');
    x.drawImage(source, source.width - sw, 0, sw, sh, 0, 0, w, h);
    var img = x.getImageData(0, 0, w, h);
    var luma = RWPWatermark.lumaFrom(img).luma;
    // Local average by a running box, radius about the height of a letter.
    var r = Math.max(2, Math.round(h * 0.12));
    var blur = new Float32Array(w * h);
    var tmp = new Float32Array(w * h);
    var i, j, s;
    for (j = 0; j < h; j++) {
      s = 0;
      for (i = -r; i <= r; i++) s += luma[j * w + Math.min(w - 1, Math.max(0, i))];
      for (i = 0; i < w; i++) {
        tmp[j * w + i] = s / (2 * r + 1);
        s += luma[j * w + Math.min(w - 1, i + r + 1)] - luma[j * w + Math.max(0, i - r)];
      }
    }
    for (i = 0; i < w; i++) {
      s = 0;
      for (j = -r; j <= r; j++) s += tmp[Math.min(h - 1, Math.max(0, j)) * w + i];
      for (j = 0; j < h; j++) {
        blur[j * w + i] = s / (2 * r + 1);
        s += tmp[Math.min(h - 1, j + r + 1) * w + i] - tmp[Math.max(0, j - r) * w + i];
      }
    }
    for (var k = 0; k < luma.length; k++) {
      var v = Math.max(0, Math.min(255, 128 + (luma[k] - blur[k]) * 5));
      img.data[k * 4] = img.data[k * 4 + 1] = img.data[k * 4 + 2] = v;
      img.data[k * 4 + 3] = 255;
    }
    x.putImageData(img, 0, 0);
    findCorner.classList.remove('hidden');
  }

  function readStill(canvas) {
    var w = Math.min(RWPWatermark.READ_WIDTH, canvas.width);
    var h = Math.round(w * canvas.height / canvas.width);
    return RWPWatermark.lumaFrom(stillCanvas(canvas, w, h).getContext('2d').getImageData(0, 0, w, h));
  }

  function formatWhen(iso) {
    var d = new Date(iso);
    return d.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' }) + ' ' +
      d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
  }

  function showFindResult(found, title, text, viewer) {
    findResult.classList.remove('hidden');
    findResult.classList.toggle('found', found);
    findResultTitle.textContent = title;
    findResultText.textContent = text;
    findResultPlays.innerHTML = '';
    if (!viewer) return;
    var table = document.createElement('table');
    var head = document.createElement('tr');
    ['Match', 'Started watching', 'Last seen', 'Where', 'Device'].forEach(function (t) {
      var th = document.createElement('th');
      th.textContent = t;
      head.appendChild(th);
    });
    table.appendChild(head);
    viewer.plays.forEach(function (p) {
      var tr = document.createElement('tr');
      [p.match, formatWhen(p.firstPlayAt), formatWhen(p.latestPlayAt), [p.city, p.country].filter(Boolean).join(', '), p.type].forEach(function (t) {
        var td = document.createElement('td');
        td.textContent = t || '';
        tr.appendChild(td);
      });
      table.appendChild(tr);
    });
    findResultPlays.appendChild(table);
  }

  findBtn.addEventListener('click', function () {
    if (findBusy || !findStills.length) return;
    findBusy = true;
    updateFindButtons();
    findResult.classList.add('hidden');
    findStatus.textContent = 'Getting the viewers…';
    drawCornerCloseUp(findStills[0].canvas);
    var to = findTo.value ? new Date(findTo.value + 'T23:59:59').toISOString() : '';
    var from = findFrom.value ? new Date(findFrom.value + 'T00:00:00').toISOString() : '';
    api('/api/account/signed-tokens/viewers?channelId=' + encodeURIComponent(findChannel.value) +
      '&from=' + encodeURIComponent(from) + '&to=' + encodeURIComponent(to)).then(function (data) {
      var viewers = data.viewers;
      if (!viewers.length) {
        findBusy = false;
        updateFindButtons();
        findStatus.textContent = '';
        showFindResult(false, 'Nobody watched in those dates', 'No Signed Tokens viewers watched this channel between those dates. Check the channel and the dates.');
        return;
      }
      findStatus.textContent = 'Reading the stills…';
      // Let the status show before the heavy work.
      setTimeout(function () {
        var prepared = RWPWatermark.prepare(findStills.map(function (s) { return readStill(s.canvas); }));
        var scores = [];
        var at = 0;
        // In batches, so the page stays responsive with thousands of viewers.
        (function batch() {
          var end = Math.min(viewers.length, at + 150);
          for (; at < end; at++) scores.push({ viewer: viewers[at], score: RWPWatermark.score(prepared, viewers[at].code) });
          if (at < viewers.length) {
            findStatus.textContent = 'Checking viewers… ' + at + ' of ' + viewers.length;
            return setTimeout(batch, 0);
          }
          scores.sort(function (a, b) { return b.score - a.score; });
          var best = scores[0];
          var second = scores[1] ? scores[1].score : 0;
          var strength = 'Match strength ' + best.score.toFixed(1) + (scores[1] ? ' (the next closest viewer: ' + second.toFixed(1) + ')' : '') + '. Chance alone rarely goes above 4.5.';
          findBusy = false;
          updateFindButtons();
          findStatus.textContent = 'Checked ' + viewers.length + ' viewer' + (viewers.length === 1 ? '' : 's') + '.';
          var verdict = RWPWatermark.verdict(best.score, second);
          if (verdict === 'found') {
            showFindResult(true, 'Viewer ' + best.viewer.viewerId, 'This recording came from their player. ' + strength, best.viewer);
          } else if (verdict === 'probable') {
            showFindResult(true, 'Probably viewer ' + best.viewer.viewerId, 'A likely match, but not a certain one. Add more stills from other moments in the recording to make sure. ' + strength, best.viewer);
          } else {
            showFindResult(false, 'No viewer found',
              "None of this channel's viewers in those dates matched. Possible reasons: the channel's Invisible code was off when it was streamed; the dates or channel are wrong; the stills include more than the video picture (crop them); or the recording is too blurry. More stills from different moments can help. " + strength);
          }
        })();
      }, 30);
    }).catch(function (err) {
      findBusy = false;
      updateFindButtons();
      findStatus.textContent = (err && err.message) || 'Something went wrong.';
    });
  });

  // The documentation as plain text (Markdown-style headings, lists, tables
  // and code blocks), read from the page as shown, so the download always
  // matches it, values included.
  function docsAsText(root) {
    function inline(node) {
      var out = '';
      Array.prototype.forEach.call(node.childNodes, function (n) {
        if (n.nodeType === 3) { out += n.nodeValue; return; }
        if (n.nodeType !== 1) return;
        var tag = n.tagName;
        if (tag === 'CODE') out += '`' + n.textContent + '`';
        else if (tag === 'B' || tag === 'STRONG') out += '**' + inline(n) + '**';
        else if (tag === 'A') out += inline(n) + (n.href && n.href.indexOf('http') === 0 ? ' (' + n.href + ')' : '');
        else if (tag === 'DIV' || tag === 'BR') out += (out ? '; ' : '') + inline(n);
        else out += inline(n);
      });
      return out.replace(/\s+/g, ' ').trim();
    }
    var blocks = [];
    function walk(node) {
      Array.prototype.forEach.call(node.children, function (el) {
        if (el.hasAttribute('data-docs-skip') || el.classList.contains('hidden')) return;
        var tag = el.tagName;
        if (tag === 'H2') blocks.push('# ' + inline(el));
        else if (tag === 'H3') blocks.push('## ' + inline(el));
        else if (tag === 'H4') blocks.push('### ' + inline(el));
        else if (tag === 'P') blocks.push(inline(el));
        else if (tag === 'UL' || tag === 'OL') {
          blocks.push(Array.prototype.map.call(el.children, function (li, i) {
            return (tag === 'OL' ? (i + 1) + '. ' : '- ') + inline(li);
          }).join('\n'));
        } else if (tag === 'PRE') blocks.push('```\n' + el.textContent.replace(/\s+$/, '') + '\n```');
        else if (tag === 'TABLE') {
          var rows = Array.prototype.map.call(el.querySelectorAll('tr'), function (tr) {
            return '| ' + Array.prototype.map.call(tr.children, function (c) { return inline(c).replace(/\|/g, '\\|'); }).join(' | ') + ' |';
          });
          var head = el.querySelector('thead tr');
          if (head) rows.splice(1, 0, '|' + Array.prototype.map.call(head.children, function () { return ' --- |'; }).join(''));
          blocks.push(rows.join('\n'));
        } else walk(el);
      });
    }
    walk(root);
    return blocks.filter(Boolean).join('\n\n') + '\n';
  }

  // The documentation as one self-contained web page: the same content,
  // with its own small stylesheet, so it opens anywhere without this site.
  function docsAsHtml(root) {
    var copy = root.cloneNode(true);
    Array.prototype.forEach.call(copy.querySelectorAll('[data-docs-skip], .hidden, button, script'), function (el) { el.remove(); });
    Array.prototype.forEach.call(copy.querySelectorAll('*'), function (el) {
      if (el.tagName === 'A' && el.href) { el.setAttribute('href', el.href); }
      Array.prototype.slice.call(el.attributes).forEach(function (attr) {
        if (['href', 'target', 'rel'].indexOf(attr.name) === -1) el.removeAttribute(attr.name);
      });
    });
    var css = [
      'body{font:15px/1.6 -apple-system,"Segoe UI",Roboto,Helvetica,Arial,sans-serif;color:#1b1c1f;max-width:860px;margin:32px auto;padding:0 20px}',
      'h1{font-size:26px;margin:0 0 12px}h2{font-size:20px;margin:36px 0 10px;padding-top:16px;border-top:1px solid #e4e4e7}h3{font-size:16px;margin:22px 0 8px}',
      'code{font:13px/1.5 ui-monospace,Menlo,Consolas,monospace;background:#f2f2f4;padding:1px 4px;border-radius:4px}',
      'pre{background:#1b1c1f;color:#f2f2f2;padding:14px 16px;border-radius:8px;overflow-x:auto}pre code{background:none;padding:0;color:inherit}',
      'table{border-collapse:collapse;width:100%;margin:10px 0;font-size:14px}th,td{border:1px solid #e4e4e7;padding:6px 8px;text-align:left;vertical-align:top}th{background:#f7f7f8}',
      '.meta{color:#666;font-size:13px}',
    ].join('\n');
    // The page's own headings are one level down from a document's (h2 for
    // the title, h3 for sections), so they're moved up one.
    var body = copy.innerHTML.replace(/<(\/?)h([2-4])>/g, function (m, slash, n) { return '<' + slash + 'h' + (n - 1) + '>'; })
      .replace(/<\/?section>/g, '');
    return '<!DOCTYPE html>\n<html lang="en">\n<head>\n<meta charset="utf-8">\n' +
      '<meta name="viewport" content="width=device-width, initial-scale=1">\n' +
      '<title>Signed Tokens: documentation</title>\n<style>\n' + css + '\n</style>\n</head>\n<body>\n' +
      '<p class="meta">Downloaded from ' + window.location.origin + ' on ' + new Date().toISOString().slice(0, 10) + '.</p>\n' +
      body + '\n</body>\n</html>\n';
  }

  function downloadFile(name, type, content) {
    var url = URL.createObjectURL(new Blob([content], { type: type }));
    var a = document.createElement('a');
    a.href = url;
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
  }

  document.getElementById('docs-download-btn').addEventListener('click', function () {
    downloadFile('signed-tokens-documentation.txt', 'text/plain;charset=utf-8',
      'Downloaded from ' + window.location.origin + ' on ' + new Date().toISOString().slice(0, 10) + '.\n\n' +
      docsAsText(tokensDocsView.querySelector('.tokens-docs')));
  });
  document.getElementById('docs-download-html-btn').addEventListener('click', function () {
    downloadFile('signed-tokens-documentation.html', 'text/html;charset=utf-8',
      docsAsHtml(tokensDocsView.querySelector('.tokens-docs')));
  });

  function loadTokensDocs() {
    var base = embedOrigin();
    return api('/api/account/signed-tokens').then(function (data) {
      var first = data.channels.length ? data.channels[0].id : 'YOUR_CHANNEL_ID';
      Array.prototype.forEach.call(tokensDocsView.querySelectorAll('.docs-base'), function (el) { el.textContent = base; });
      Array.prototype.forEach.call(tokensDocsView.querySelectorAll('.docs-channel'), function (el) { el.textContent = first; });
      var uploadBase = data.uploadBase || 'https://upload.' + window.location.hostname;
      Array.prototype.forEach.call(tokensDocsView.querySelectorAll('.docs-upload-base'), function (el) { el.textContent = uploadBase; });

      var channels = document.getElementById('docs-channels');
      channels.innerHTML = '';
      if (!data.channels.length) channels.textContent = 'None yet: switch a channel\'s Your website to Signed Tokens.';
      data.channels.forEach(function (c) {
        var line = document.createElement('div');
        var code = document.createElement('code');
        code.textContent = c.id;
        line.appendChild(code);
        line.appendChild(document.createTextNode(' (' + c.name + ')'));
        channels.appendChild(line);
      });
      var s = data.settings;
      document.getElementById('docs-domains').textContent = s.domains.length ? s.domains.join(', ') : 'None yet: add them under Manage, or the player won\'t appear anywhere.';
      document.getElementById('docs-secret').textContent = s.hasSecret ? 'Made on ' + formatWhen(s.secretCreatedAt) + ' (shown only when made).' : 'Not made yet: create one under Manage.';

      document.getElementById('docs-iframe').textContent =
        '<iframe\n  src="' + base + '/embed/' + first + '?token=TOKEN"\n' +
        '  style="width:100%;aspect-ratio:16/9;border:0;"\n' +
        '  allow="autoplay *; fullscreen *" allowfullscreen></iframe>';
      document.getElementById('docs-audio-iframe').textContent =
        '<iframe\n  src="' + base + '/embed/' + first + '/audio?token=TOKEN"\n' +
        '  style="width:100%;height:80px;border:0;"\n' +
        '  allow="autoplay *"></iframe>';

      document.getElementById('docs-spec').textContent = [
        'SIGNED TOKENS - INTEGRATION SPEC',
        '',
        'Goal: show a members-only live stream on the club site.',
        'The club site server signs a JWT; the player verifies it.',
        'Optional API, all with a stats token: viewing records, match summaries, find the viewer,',
        'stream status. Also optional: live events to the club server, player messages (below).',
        '',
        'Player URL:  ' + base + '/embed/{CHANNEL_ID}?token={JWT}',
        'Channel ID:  ' + first,
        'Embed:       <iframe src="{player URL}" allow="autoplay *; fullscreen *" allowfullscreen',
        '               style="width:100%;aspect-ratio:16/9;border:0;"></iframe>',
        'Page:        must be https, on a domain listed under Manage > Club site.',
        'Audio:       ' + base + '/embed/{CHANNEL_ID}/audio?token={JWT} - sound only.',
        '             Needs a token with "media":"audio"; same rules otherwise.',
        '             Only plays once an Audio player output has been added to the',
        '             channel (+ Add output) and is switched on.',
        '             <iframe src="{audio URL}" allow="autoplay *"',
        '               style="width:100%;height:80px;border:0;"></iframe>',
        '',
        'JWT:         compact JWS, header {"alg":"HS256","typ":"JWT"}, HMAC-SHA256',
        '             with the shared secret (server-side only; env RWP_TOKEN_SECRET).',
        'Claims:',
        '  sub    string, required, 1-100 chars. Stable unique member ID (not email).',
        '  ch     string, required. Must equal CHANNEL_ID in the URL.',
        '  exp    number, required. Unix seconds.',
        '  iat    number, optional. Unix seconds.',
        '  match  string, optional, <=200 chars. Match name for stats.',
        '  match_id string, optional, 1-100 chars. The club site\'s own fixed ID for',
        '         the match; records group by it. Send it in every token.',
        '  media  "video" or "audio", optional. Which player the token opens.',
        '         Left out = video only. A member allowed both gets two tokens.',
        '  scope  never in a player token (a token with scope is a stats token).',
        'Rules:',
        '  exp - (iat or now) <= 43200 (12 h). iat <= now + 60. exp > now - 60.',
        '  Recommended: exp = min(kickoff + 4h, now + 12h).',
        '  Make a new token on every page load; only for members allowed to watch.',
        '  Never send the secret to the browser. Do not cache pages containing tokens.',
        '',
        'Behaviour:',
        '  Invalid/missing/too-long token -> club refusal message + link to club site.',
        '  Expired token (at load or later) -> "Your access to this stream has ended".',
        '  Same sub opens the channel elsewhere -> older page stops within ~5 s,',
        '    shows a message and a "Watch here instead" button. Nothing to build.',
        '  Player URL opened directly in a tab (not in an iframe) -> refused.',
        '  Before the stream starts the player shows the offline thumbnail and',
        '    goes live by itself.',
        '',
        'Viewing records (for refunds): one session per player opening.',
        '  GET ' + base + '/api/viewing/{CHANNEL_ID}?viewer={sub}[&match_id={id}]',
        '  Authorization: Bearer {STATS_TOKEN}  (server-side only; no CORS)',
        '  STATS_TOKEN: HS256 JWT, same secret, {"scope":"stats:read","iat":now,"exp":now+60}',
        '    scope exactly stats:read; iat and exp required; exp - iat <= 300.',
        '  200 { viewer, recorded_from, matches: [{ match_id, match,',
        '        broadcast: { started_at, ended_at, gaps: [{ from, to }] } | null,',
        '        sessions: [{ id, media, opened_at, first_played_at, last_played_at,',
        '          played_seconds, startup_seconds, stall_count, stall_seconds,',
        '          errors: [{ at, code }], end_reason, device,',
        '          server_seen_seconds, server_last_seen_at }] }] }',
        '  Newest match first. null = not recorded (never 0). Times UTC ISO 8601.',
        '  end_reason: closed | other_device | expired | stream_ended | error |',
        '    lost_contact | null (still open).',
        '  400 bad viewer/match_id, 401 bad stats token, 404 not your channel,',
        '  429 over 60/min per account. On any failure show "viewing records',
        '    aren\'t available" - never treat a failure as "didn\'t watch".',
        'Match summaries: every member\'s sessions per match, added up.',
        '  GET ' + base + '/api/viewing/{CHANNEL_ID}/matches[?match_id={id}][&limit=1-50, default 10]',
        '  Same stats token, limit and errors (400 also for a bad limit).',
        '  200 { recorded_from, matches: [{ match_id, match, first_opened_at, broadcast,',
        '        viewers, sessions, never_played, played_seconds_median | null,',
        '        viewers_with_freezes, stall_count, stall_seconds,',
        '        errors: { code: sessions }, end_reasons: { reason | open: sessions },',
        '        worst_affected: [{ viewer, sessions, played_seconds, stall_count,',
        '          stall_seconds, errors }] (up to 10) }] }  Newest first.',
        '',
        'Find the viewer: which member\'s player a leaked recording came from.',
        '  POST ' + base + '/api/viewing/{CHANNEL_ID}/find[?from=YYYY-MM-DD][&to=YYYY-MM-DD]',
        '  Same stats token. multipart/form-data, field "files": up to 12 files, 200 MB each',
        '    (PNG/JPEG/WebP pictures, MP4/MOV/MKV/WebM clips). Default dates: last 14 days (UTC).',
        '  200 { result: found | probable | not_found | no_viewers, viewer | null, score,',
        '        next_score, closest: [{ viewer, score }] (top 5), checked, stills,',
        '        unreadable: [names], invisible_code_on, from, to }',
        '  400 bad/unreadable files or dates, 413 file too big, 429 over 60/min or',
        '  20 searches/hour, 503 busy (Retry-After). Allow a long timeout (~2 min).',
        'Find the viewer from the admin\'s browser (big clips; skips the 100 MB limit):',
        '  Club server makes an UPLOAD_TOKEN: HS256, same secret,',
        '    {"scope":"find:upload","ch":CHANNEL_ID,"jti":unique<=100 chars,"iat":now,',
        '     "exp":<=iat+900, "from"?, "to"?}. One accepted upload per jti; a failed',
        '    upload can retry with the same token until exp. Admins only.',
        '  Browser: POST ' + uploadBase + '/api/viewing/{CHANNEL_ID}/find/uploads',
        '    Authorization: Bearer {UPLOAD_TOKEN}; multipart "files": <=12 files,',
        '    200 MB each, 500 MB in all. Page must be https on an allowed domain (CORS).',
        '    That address answers nothing else (404).',
        '    202 { search_id: "find_..." }. 400 bad form/dates, 401 bad/used/expired',
        '    token, 403 other domain, 413 too big, 429 20/hour, 503 busy or low disk',
        '    (Retry-After). An upload stalled for 30 s is ended.',
        '  Club server: GET ' + base + '/api/viewing/{CHANNEL_ID}/find/{search_id}',
        '    with a STATS_TOKEN (no CORS), every ~5 s:',
        '    200 { status: queued | reading | done | failed, result: {POST /find reply} | null,',
        '          error: unreadable | expired | other | null }',
        '    Queued while any channel is live (may finish after the match). expired =',
        '    still queued after 24 h. Kept 1 h after finishing, then 404.',
        '',
        'Live events (optional): POST to the club\'s https address (set under Manage >',
        '  Live events; query string kept). JSON { id, type, channel, at, problem, status }.',
        '  type: stream.started (live, ~15 s after connecting) | stream.dropped (no data',
        '    10 s; at = when data stopped) | stream.recovered (data back 5 s) |',
        '    stream.ended (5 min after a drop) | stream.problem_started |',
        '    stream.problem_cleared (problem = code; at = when it began failing/passing)',
        '    | test. status = the stream status below, at that moment.',
        '  Header RWP-Signature: t={unix},v1={hex}[,v1={hex}] - v1 = HMAC-SHA256(secret,',
        '    "rwp-event." + t + "." + raw body). Accept if any v1 matches (two for 24 h',
        '    after a new secret) and |now - t| <= 300.',
        '  Reply 2xx within 10 s. Retries after 5 s, 15 s, 1 min, 5 min, 15 min, same id',
        '    and body; in order. Deduplicate by id.',
        'Stream status: GET ' + base + '/api/viewing/{CHANNEL_ID}/status (stats token,',
        '  own 60/min). 200 { checked_at, state: offline | live | dropped, since,',
        '    broadcast | null, video: { width, height, fps, bitrate_kbps } | null,',
        '    audio: { present, level_db, bitrate_kbps } | null,',
        '    problems: [{ code, since }], not_checked: [codes], audio_player_on }',
        '  codes: no_sound (< -60 dBFS or no track, 20 s), black_picture (15 s),',
        '    frozen_picture (30 s), weak_connection (30 s). Cleared after 10 s good.',
        '  Picture checks need a 2 s keyframe interval; a frozen camera behind a',
        '    moving clock or scoreboard isn\'t spotted.',
        '',
        'Player messages: the iframe postMessages the page (its exact origin, https on an',
        '  allowed domain only): { source: "rwp-player", version: 1, channel, media,',
        '  state, since, error, muted }. state: waiting | ready | loading | playing |',
        '  paused | frozen | error | other_device | expired | refused | ended.',
        '  error (state error): network | media | blocked_country | other.',
        '  On change and every 15 s. Ask: iframe.contentWindow.postMessage({ source:',
        '  "rwp-page", version: 1, type: "get_state" }, "' + base + '"). Check',
        '  e.origin === "' + base + '". Firefox needs the referrer (not no-referrer).',
        '',
        'A new secret: the old one still works for 24 h (or until stopped early).',
        'Deleting the secret stops every existing token working.'
      ].join('\n');
    }).catch(function (err) { showAlert(err.message); });
  }

  tokensSecretBtn.addEventListener('click', function () {
    (tokensHasSecret ? confirmDialog({
      title: 'Make a new secret?',
      message: 'The old one keeps working for 24 hours, so nobody watching is cut off. Give the new one to the club site within that time.',
      confirmText: 'Make new secret',
    }) : Promise.resolve(true)).then(function (ok) {
      if (!ok) return;
      api('/api/account/signed-tokens/secret', { method: 'POST' })
        .then(function (data) {
          tokensSecretValue.value = data.secret;
          tokensSecretBackdrop.classList.remove('hidden');
          return loadTokensPage();
        })
        .catch(function (err) { showAlert(err.message); loadTokensPage(); });
    });
  });

  document.getElementById('tokens-previous-stop-btn').addEventListener('click', function () {
    confirmDialog({
      title: 'Stop the old secret now?',
      message: 'Links the club site made with it stop working straight away, including for anyone watching with one.',
      confirmText: 'Stop it now', danger: true,
    }).then(function (ok) {
      if (!ok) return;
      api('/api/account/signed-tokens/secret/previous', { method: 'DELETE' })
        .then(loadTokensPage)
        .catch(function (err) { showAlert(err.message); loadTokensPage(); });
    });
  });

  tokensSecretDeleteBtn.addEventListener('click', function () {
    confirmDialog({
      title: 'Delete the secret?',
      message: 'Every link the club site gives out stops working, and nobody can watch your Signed Tokens channels until you make a new secret and the club site starts using it.',
      confirmText: 'Delete secret', danger: true,
    }).then(function (ok) {
      if (!ok) return;
      api('/api/account/signed-tokens/secret', { method: 'DELETE' })
        .then(loadTokensPage)
        .catch(function (err) { showAlert(err.message); loadTokensPage(); });
    });
  });

  document.getElementById('tokens-secret-done-btn').addEventListener('click', function () {
    tokensSecretValue.value = '';
    tokensSecretBackdrop.classList.add('hidden');
  });

  document.getElementById('tokens-settings-save-btn').addEventListener('click', function () {
    tokensSettingsStatus.classList.remove('error');
    tokensSettingsStatus.textContent = 'Saving...';
    api('/api/account/signed-tokens/settings', {
      method: 'PATCH',
      body: JSON.stringify({ domains: tokensDomainsInput.value, siteUrl: tokensSiteUrlInput.value, refusalMessage: tokensRefusalInput.value }),
    }).then(function () {
      tokensSettingsStatus.textContent = 'Saved';
      return loadTokensPage();
    }).catch(function (err) {
      tokensSettingsStatus.classList.add('error');
      tokensSettingsStatus.textContent = err.message;
    });
  });

  // ===================== Header dropdowns (Help, Signed Tokens) =====================
  var headerMenus = [
    { btn: document.getElementById('help-menu-btn'), panel: document.getElementById('help-menu-panel') },
    { btn: document.getElementById('tokens-menu-btn'), panel: document.getElementById('tokens-menu-panel') },
  ];

  function closeMenu(menu) {
    menu.panel.classList.add('hidden');
    menu.btn.classList.remove('help-menu-btn-open');
    menu.btn.setAttribute('aria-expanded', 'false');
  }
  function closeAllMenus() {
    headerMenus.forEach(closeMenu);
  }
  headerMenus.forEach(function (menu) {
    menu.btn.addEventListener('click', function (e) {
      e.stopPropagation();
      var opening = menu.panel.classList.contains('hidden');
      // Only one open at a time.
      closeAllMenus();
      if (opening) {
        menu.panel.classList.remove('hidden');
        menu.btn.classList.add('help-menu-btn-open');
        menu.btn.setAttribute('aria-expanded', 'true');
      }
    });
  });
  // Any click elsewhere on the page (including a route change triggered by
  // one of a menu's own links) closes them - without this one would stay
  // open hovering over whatever view you just navigated to.
  document.addEventListener('click', closeAllMenus);
  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape') closeAllMenus();
  });

  logoutBtn.addEventListener('click', function () {
    // A real navigation, not a fetch - /auth/logout destroys the local
    // session then redirects through Auth0's own logout endpoint (clearing
    // Auth0's SSO session too, so logging back in actually re-prompts
    // instead of silently reusing it), which only works as a browser
    // redirect, not an XHR/fetch call.
    window.location.href = '/auth/logout';
  });

  // The site admins' message (admin panel → Announcement). A closed one
  // stays closed on this device until the message is changed.
  function showAnnouncement(a) {
    var box = document.getElementById('site-announcement');
    var closedKey = 'announcementClosed';
    var closed = null;
    try { closed = localStorage.getItem(closedKey); } catch (e) { /* private mode */ }
    if (!a || (a.closable && closed === a.updatedAt)) { box.classList.add('hidden'); return; }
    document.getElementById('site-announcement-text').textContent = a.message;
    var close = document.getElementById('site-announcement-close');
    close.classList.toggle('hidden', !a.closable);
    close.onclick = function () {
      try { localStorage.setItem(closedKey, a.updatedAt); } catch (e) { /* private mode */ }
      box.classList.add('hidden');
    };
    box.classList.remove('hidden');
  }

  api('/api/me').then(function (data) {
    if (data.authenticated) {
      accountFeatures = data.features || accountFeatures;
      document.getElementById('footer-account').textContent = '\u00b7 Signed in as ' + data.email;
      isSiteAdmin = !!data.isSiteAdmin;
      document.getElementById('admin-panel-btn').classList.toggle('hidden', !isSiteAdmin);
      document.getElementById('stream-test-link').classList.toggle('hidden', !isSiteAdmin);
      // A site admin viewing as this user: a banner, and the way back.
      if (data.viewedBy) {
        var banner = document.createElement('div');
        banner.className = 'view-as-banner';
        banner.setAttribute('role', 'status');
        var text = document.createElement('span');
        text.textContent = 'You\'re viewing as ' + (data.name || data.email) + (data.orgName ? ' (' + data.orgName + ')' : '') + '. Anything you change is real.';
        var back = document.createElement('button');
        back.type = 'button';
        back.textContent = 'Back to admin panel';
        back.addEventListener('click', function () {
          api('/api/view-as/stop', { method: 'POST' }).then(function (r) { window.location.href = r.redirect; });
        });
        banner.appendChild(text);
        banner.appendChild(back);
        document.body.prepend(banner);
      }
      showAnnouncement(data.announcement);
      enterDashboard();
    } else {
      window.location.href = '/login';
    }
  });
})();
