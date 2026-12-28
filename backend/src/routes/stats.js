const express = require('express');
const ExcelJS = require('exceljs');
const PDFDocument = require('pdfkit-table');
const { readDb } = require('../db');
const { requireAuth } = require('../authMiddleware');
const plays = require('../plays');
const signedTokens = require('../signedTokens');
const { currentAccount, ownsChannel } = require('../accounts');
const statsTemplateExport = require('../statsTemplateExport');
const platformStats = require('../platformStats');

const router = express.Router();

// Shared by all three export formats - same columns/order as the on-screen
// table, so a CSV/Excel/PDF export always matches what you were just
// looking at, filters included.
const EXPORT_COLUMNS = [
  { header: 'Latest Play', key: 'latestPlayAt' },
  { header: 'Channel', key: 'channelName' },
  { header: 'Title', key: 'title' },
  { header: 'Description', key: 'description' },
  { header: 'Platform', key: 'platformLabel' },
  { header: 'Views', key: 'views' },
  { header: 'Peak Live Viewers', key: 'peakLiveViewers' },
  { header: 'Average Live Viewers', key: 'avgLiveViewers' },
  { header: 'Type', key: 'type' },
  { header: 'IP Address', key: 'ip' },
  { header: 'Country', key: 'country' },
  { header: 'Region', key: 'region' },
  { header: 'City', key: 'city' },
  { header: 'First Play', key: 'firstPlayAt' },
];

// Signed Tokens rows also say which viewer and match. Only added when the
// export has such rows, so other channels' exports are unchanged.
const VIEWER_COLUMNS = [
  { header: 'Viewer ID', key: 'viewerId' },
  { header: 'Match', key: 'matchTitle' },
];

function exportColumnsFor(rows) {
  if (!rows.some((r) => r.viewerId)) return EXPORT_COLUMNS;
  const at = EXPORT_COLUMNS.findIndex((c) => c.key === 'platformLabel') + 1;
  return EXPORT_COLUMNS.slice(0, at).concat(VIEWER_COLUMNS, EXPORT_COLUMNS.slice(at));
}

// Signed Tokens: the match a play belongs to - the token's match name, or
// the broadcast it's part of when the club site didn't give one.
function viewerFromToken(claims, channel) {
  if (claims.match) return { viewerId: claims.sub, matchKey: `match:${claims.match}`, matchTitle: claims.match };
  const started = channel.lastLiveAt ? new Date(channel.lastLiveAt) : new Date();
  const when = started.toLocaleString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', timeZone: 'Europe/London' });
  return { viewerId: claims.sub, matchKey: `stream:${channel.lastLiveAt || ''}`, matchTitle: `Stream on ${when}` };
}

const PLATFORM_LABELS = { website: 'Website', audio: 'Audio', youtube: 'YouTube', facebook: 'Facebook' };
// Counted one row per listener or viewer, with an IP address.
const PER_PERSON = new Set(['website', 'audio']);

// Website rows are one-row-per-visitor, so each one counts as 1 view and
// carries its own device type/IP; YouTube/Facebook rows are an aggregate
// across every viewer (see platformStats.js; older ones were imported from
// Restream before the direct outputs existed) with their own view count but no single device type or IP, so those
// show as "Various" instead. A direct broadcast's views stay blank until
// they're first fetched, rather than showing as 1.
function withDisplayFields(rows) {
  return rows.map((p) => Object.assign({}, p, {
    platformLabel: PLATFORM_LABELS[p.platform] || p.platform,
    views: p.views != null ? p.views : (PER_PERSON.has(p.platform) ? 1 : null),
    type: p.type || 'Various',
    // Website rows lose their IP after 13 months (see plays.js).
    ip: p.ip || (PER_PERSON.has(p.platform) ? 'Deleted' : 'Various'),
  }));
}

function exportRows(req) {
  return withDisplayFields(plays.listPlays({
    owner: currentAccount(req),
    channelId: req.query.channelId || undefined,
    from: req.query.from || undefined,
    to: req.query.to || undefined,
  }));
}

// Human-readable description of whatever filters are active, used as the
// PDF's subtitle so the export is self-explanatory once it's saved/printed
// and separated from the dashboard it came from.
function exportFilterSummary(req) {
  const parts = [];
  if (req.query.channelId) {
    const db = readDb();
    const channel = db.channels[req.query.channelId];
    parts.push(ownsChannel(channel, currentAccount(req)) ? channel.name : 'Unknown channel');
  } else {
    parts.push('All channels');
  }
  if (req.query.from || req.query.to) {
    const from = req.query.from ? new Date(req.query.from).toLocaleDateString() : 'the start';
    const to = req.query.to ? new Date(req.query.to).toLocaleDateString() : 'now';
    parts.push(`${from} to ${to}`);
  }
  return parts.join(', ');
}

// Cloudflare (and most CDNs) set this to the actual visitor's IP - req.ip
// would otherwise reflect the CDN/proxy hop instead, even with Express's
// trust proxy setting, since that only accounts for the CDN's own X-Forwarded-For.
function clientIp(req) {
  return req.headers['cf-connecting-ip'] || req.ip;
}

// Called from the embed player itself once real playback starts, and then
// periodically while it keeps playing. Public - viewers aren't logged in -
// so this only ever writes a play record, never reveals anything back about
// the channel. Skipped entirely for an admin session, since the dashboard's
// own live preview loads this exact same player - without this, checking on
// your own stream would count as a viewer and pollute the Stats history.
router.post('/track', (req, res) => {
  // Signed-in views aren't counted, except a test token's (see asViewer).
  const isAdmin = !!(req.session && req.session.isAdmin) && !require('../embedSecurity').asViewer(req);
  const channelId = req.body && req.body.channelId;
  if (!isAdmin && typeof channelId === 'string' && channelId) {
    // Signed Tokens: only a viewer with a valid token and the current
    // session counts, and the row records who and which match.
    const channel = readDb().channels[channelId];
    let viewer = null;
    if (signedTokens.isTokensMode(channel)) {
      const access = signedTokens.viewerAccess(req, channel, { audio: req.body.source === 'audio' });
      if (!access.ok) return res.status(204).end();
      viewer = viewerFromToken(access.claims, channel);
    }
    plays.recordPlay({
      channelId,
      ip: clientIp(req),
      userAgent: req.headers['user-agent'] || '',
      source: ['public-link', 'audio'].includes(req.body.source) ? req.body.source : 'website',
      viewer,
    });
  }
  res.status(204).end();
});

router.get('/', requireAuth, (req, res) => {
  const db = readDb();
  const account = currentAccount(req);
  const channels = Object.values(db.channels)
    .filter((c) => c.owner === account)
    .map((c) => ({ id: c.id, name: c.name }))
    .sort((a, b) => a.name.localeCompare(b.name));

  const rows = withDisplayFields(plays.listPlays({
    owner: account,
    channelId: req.query.channelId || undefined,
    from: req.query.from || undefined,
    to: req.query.to || undefined,
  }));

  res.json({ channels, plays: rows });
});

function csvField(value) {
  const str = value === null || value === undefined ? '' : String(value);
  if (/[",\n]/.test(str)) return '"' + str.replace(/"/g, '""') + '"';
  return str;
}

// Admin-only bulk delete, driven by the Stats page's row checkboxes/"Delete
// selected" button. Body is { ids: [...] } rather than a query string, since
// this can legitimately be a large batch (e.g. selecting hundreds of rows).
router.delete('/', requireAuth, (req, res) => {
  const ids = Array.isArray(req.body && req.body.ids)
    ? req.body.ids.filter((id) => typeof id === 'string')
    : [];
  if (!ids.length) return res.status(400).json({ error: 'ids is required' });

  const deletedCount = plays.deletePlays(ids, currentAccount(req));
  platformStats.excludeRows(ids, currentAccount(req));
  res.json({ deletedCount });
});

// "Refresh now" for the direct YouTube/Facebook rows - they also refresh by
// themselves (see platformStats.js).
router.post('/platforms/refresh', requireAuth, async (req, res) => {
  try {
    res.json(await platformStats.refreshNow(currentAccount(req)));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

function csvFor(rows) {
  const columns = exportColumnsFor(rows);
  const lines = [columns.map((c) => csvField(c.header)).join(',')];
  rows.forEach((p) => {
    lines.push(columns.map((c) => csvField(p[c.key])).join(','));
  });
  return lines.join('\n');
}

router.get('/export.csv', requireAuth, (req, res) => {
  res.setHeader('Content-Type', 'text/csv');
  res.setHeader('Content-Disposition', 'attachment; filename="stats.csv"');
  res.send(csvFor(exportRows(req)));
});

// The admin panel's "Download their stats" (routes/admin.js).
router.csvForOwner = (owner) => csvFor(withDisplayFields(plays.listPlays({ owner })));

// Actual dates (not strings) for latestPlayAt/firstPlayAt so the sheet
// stays sortable/filterable in Excel like any other date column, matching
// the dd/mm/yyyy the dashboard itself shows.
const EXCEL_DATE_KEYS = new Set(['latestPlayAt', 'firstPlayAt']);
const EXCEL_DATE_FORMAT = 'dd/mm/yyyy hh:mm';

router.get('/export.xlsx', requireAuth, async (req, res) => {
  const rows = exportRows(req);

  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet('Stats');
  const columns = exportColumnsFor(rows);
  sheet.columns = columns.map((c) => ({
    header: c.header,
    key: c.key,
    width: Math.max(c.header.length + 2, 16),
    style: EXCEL_DATE_KEYS.has(c.key) ? { numFmt: EXCEL_DATE_FORMAT } : undefined,
  }));
  sheet.getRow(1).font = { bold: true };

  rows.forEach((p) => {
    const row = {};
    columns.forEach((c) => {
      row[c.key] = EXCEL_DATE_KEYS.has(c.key) && p[c.key] ? new Date(p[c.key]) : p[c.key];
    });
    sheet.addRow(row);
  });

  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', 'attachment; filename="stats.xlsx"');
  await workbook.xlsx.write(res);
  res.end();
});

// A separate shape from the row-per-play exports above - one row per
// service (date + AM/PM, derived from timestamps - see
// statsTemplateExport.js) with website/facebook/youtube as columns and a
// stacked bar chart, matching a specific spreadsheet format the admin
// already uses. Single-channel only: mixing more than one channel's
// services into the same date+AM/PM buckets wouldn't mean anything. Always
// the trailing 6 months (see statsTemplateExport.js's last6MonthsRange) -
// a fixed-window snapshot report, not filtered by the page's own From/To.
router.get('/export-template.xlsx', requireAuth, async (req, res) => {
  const channelId = req.query.channelId;
  if (!channelId) return res.status(400).json({ error: 'Select a single channel first' });

  const db = readDb();
  const channel = db.channels[channelId];
  if (!ownsChannel(channel, currentAccount(req))) return res.status(404).json({ error: 'Channel not found' });

  const workbook = await statsTemplateExport.buildTemplateWorkbook({
    channelId,
    channelName: channel.name,
  });

  const safeName = channel.name.replace(/[^a-z0-9]+/gi, '_').replace(/^_+|_+$/g, '') || 'channel';
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="${safeName}_livestream_stats.xlsx"`);
  await workbook.xlsx.write(res);
  res.end();
});

// Landscape so all 14 columns (Description especially) have room to breathe
// instead of being squeezed into a portrait page.
router.get('/export.pdf', requireAuth, async (req, res) => {
  const rows = exportRows(req);

  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', 'attachment; filename="stats.pdf"');

  const doc = new PDFDocument({ margin: 30, size: 'A4', layout: 'landscape' });
  doc.pipe(res);

  doc.fontSize(16).text('Stats Export', { align: 'left' });
  doc.moveDown(0.2);
  doc.fontSize(10).fillColor('#666').text(exportFilterSummary(req));
  doc.fillColor('#000');
  doc.moveDown(1);

  const pdfColumns = exportColumnsFor(rows);
  await doc.table(
    {
      headers: pdfColumns.map((c) => c.header),
      rows: rows.map((p) => pdfColumns.map((c) => (p[c.key] === null || p[c.key] === undefined ? '' : String(p[c.key])))),
    },
    {
      // Must add up to no more than the landscape page's 782pt between margins.
      // The second set has room for Viewer ID and Match (after Platform).
      columnsSize: pdfColumns.length === EXPORT_COLUMNS.length
        ? [62, 55, 70, 85, 45, 32, 38, 40, 40, 62, 52, 50, 50, 62]
        : [58, 55, 60, 60, 45, 50, 60, 32, 38, 40, 40, 56, 50, 40, 40, 58],
      prepareHeader: () => doc.fontSize(8).font('Helvetica-Bold'),
      prepareRow: () => doc.fontSize(8).font('Helvetica'),
    }
  );

  doc.end();
});

module.exports = router;
