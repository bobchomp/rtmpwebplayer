require('dotenv').config();

// Before any other module loads, so everything reads the migrated ownership.
require('./accounts').migrateOwnership();
// The first time: ADMIN_EMAIL's accounts move into the user list (users.js).
require('./users').migrateFromAdminEmail();

const express = require('express');
const session = require('express-session');
const { sharedStore } = require('./sessionStore');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');

const authRoutes = require('./routes/auth');
const auth0Routes = require('./routes/auth0');
const channelRoutes = require('./routes/channels');
const rtmpHooks = require('./routes/rtmpHooks');
const hlsProxy = require('./routes/hlsProxy');
const embed = require('./routes/embed');
const tokenAccount = require('./routes/tokenAccount');
const play = require('./routes/play');
const watch = require('./routes/watch');
const youtubeAuth = require('./routes/youtubeAuth');
const youtube = require('./youtube');
const facebookAuth = require('./routes/facebookAuth');
const facebook = require('./facebook');
const statsRoutes = require('./routes/stats');
const geoip = require('./geoip');
const { requireAuth, requireSiteAdmin } = require('./authMiddleware');
const { devPinGate } = require('./devPin');
const { IS_DEV_SITE, withDevBanner, stripDevSiteLinkOnDevSite, stripStatusLinkOnDevSite } = require('./devBanner');

// Anyone who knows the session secret can forge an admin session cookie, so
// refuse to start rather than fall back to a guessable one.
const SESSION_SECRET = process.env.SESSION_SECRET;
if (!SESSION_SECRET || SESSION_SECRET === 'change-me') {
  console.error('SESSION_SECRET is missing or still "change-me" - set it in .env (openssl rand -hex 32).');
  process.exit(1);
}

// Encrypts credentials an older version left unencrypted in db.json.
require('./db').encryptStoredCredentials();

const app = express();
app.set('trust proxy', 1);
app.disable('x-powered-by');

// /embed is meant to be iframed on other sites and sets its own
// frame-ancestors (see embedSecurity.js); everything else, the dashboard
// included, may only be framed by this site itself, which blocks
// clickjacking an admin into pressing a button.
app.use((req, res, next) => {
  res.set('X-Content-Type-Options', 'nosniff');
  res.set('Referrer-Policy', 'strict-origin-when-cross-origin');
  if (req.secure) res.set('Strict-Transport-Security', 'max-age=31536000');
  if (!req.path.startsWith('/embed')) {
    res.set('X-Frame-Options', 'SAMEORIGIN');
    res.set('Content-Security-Policy', "frame-ancestors 'self'");
  }
  next();
});

// Stands in for "when was this last deployed" in the dashboard footer -
// deploy.sh always rebuilds and restarts the backend container, so process
// start time and last deploy are effectively the same moment in practice.
const SERVER_STARTED_AT = new Date().toISOString();

// The upload address answers only its upload route (uploadHost.js).
app.use(require('./uploadHost').onlyUploads);

app.use(express.json());
app.use(express.urlencoded({ extended: true })); // nginx-rtmp posts form-encoded webhooks

// Dev site only (no-op on production): everything below needs the PIN.
app.use(devPinGate);

app.use(
  session({
    name: 'rwp.sid',
    secret: SESSION_SECRET,
    resave: false,
    saveUninitialized: false,
    store: sharedStore(),
    cookie: {
      httpOnly: true,
      sameSite: 'lax',
      // 'auto' marks the cookie secure only when the request is actually HTTPS
      // (directly, or via trust-proxied X-Forwarded-Proto from Caddy).
      secure: 'auto',
      // How long a dashboard sign-in lasts, from signing in: 21 days.
      maxAge: 1000 * 60 * 60 * 24 * 21,
    },
  })
);

const UPLOADS_DIR = path.join(__dirname, '..', 'uploads');
if (!fs.existsSync(UPLOADS_DIR)) fs.mkdirSync(UPLOADS_DIR, { recursive: true });
app.use('/uploads', express.static(UPLOADS_DIR));

app.get('/healthz', (req, res) => res.send('ok'));

// For the status site's "Video Playback" check: whether the backend can reach
// the rtmp container's internal HLS server, which serves every viewer's video.
// Any HTTP answer counts as up (a bare /hls/ is a 403 from nginx); only an
// unreachable or hung server is down. Works whether or not anything is live.
app.get('/healthz/video', async (req, res) => {
  const hlsBase = process.env.HLS_INTERNAL_URL || 'http://rtmp:8080';
  res.set('Cache-Control', 'no-store');
  try {
    await fetch(`${hlsBase}/hls/`, { signal: AbortSignal.timeout(5000) });
    res.send('ok');
  } catch (err) {
    res.status(503).send('video server unreachable');
  }
});

app.get('/api/config', (req, res) => {
  res.json({
    publicHost: process.env.PUBLIC_HOST || req.hostname,
    // Separate from publicHost: if you're behind a CDN proxy (e.g. Cloudflare)
    // that doesn't forward the RTMP port, set this to your server's raw IP
    // (or an unproxied hostname) so the dashboard shows a working RTMP URL.
    rtmpHost: process.env.RTMP_PUBLIC_HOST || process.env.PUBLIC_HOST || req.hostname,
    rtmpPort: process.env.RTMP_PORT || 1935,
    // Shows "YouTube" in the Add output popup when Google keys are set.
    youtubeEnabled: youtube.isConfigured(),
    facebookEnabled: facebook.isConfigured(),
    serverStartedAt: SERVER_STARTED_AT,
  });
});

// Admin-only download of downloads/load-test.js (see the Stream Test dashboard
// page) - not under express.static, so it's never reachable without a login.
// Site admins only: it sends hundreds of pretend viewers to the live site.
app.get('/api/tools/load-test.js', requireSiteAdmin, (req, res) => {
  res.download(path.join(__dirname, 'downloads', 'load-test.js'), 'load-test.js');
});

app.use('/api', authRoutes);
app.use('/auth', auth0Routes);
app.use('/api/channels', channelRoutes);
app.use('/api/account/signed-tokens', tokenAccount);
app.use('/api/admin', require('./routes/admin'));
app.use('/api/play', play);
app.use('/api/rtmp', rtmpHooks);
app.use('/api/youtube', youtubeAuth);
app.use('/api/facebook', facebookAuth);
app.use('/api/stats', statsRoutes);
app.use('/api/viewing', require('./routes/viewing'));
app.use('/live', hlsProxy);
app.use('/embed', embed);
app.use('/watch', watch);

const PUBLIC_DIR = path.join(__dirname, 'public');

// Loaded (and, on the dev stack, banner-injected) once at startup rather than
// per-request - none of this changes while the process is running.
// Each page asks for its own stylesheet and scripts with a short hash of
// their contents (/style.css?v=1a2b3c4d), so after a deploy no browser or
// proxy in between can pair the new page with an old stylesheet.
function withFileVersions(html) {
  return html.replace(/(href|src)="\/([\w-]+\.(?:css|js))"/g, (whole, attr, file) => {
    try {
      const hash = crypto.createHash('sha256').update(fs.readFileSync(path.join(PUBLIC_DIR, file))).digest('hex').slice(0, 8);
      return `${attr}="/${file}?v=${hash}"`;
    } catch (err) {
      return whole;
    }
  });
}

function loadHtmlPage(filename) {
  return withFileVersions(withDevBanner(fs.readFileSync(path.join(PUBLIC_DIR, filename), 'utf8')));
}

const homepageHtml = stripStatusLinkOnDevSite(stripDevSiteLinkOnDevSite(loadHtmlPage('index.html')));
const dashboardHtml = stripStatusLinkOnDevSite(loadHtmlPage('dashboard.html'));
const loginHtml = loadHtmlPage('login.html');
const adminHtml = loadHtmlPage('admin.html');
const privacyHtml = loadHtmlPage('privacy.html');

// These pages (and every static asset under PUBLIC_DIR, below) change on
// every deploy but carry no cache-busting filename/hash, so without an
// explicit header a browser's own heuristic caching can easily keep serving
// a stale /app.js or /style.css against a freshly-deployed HTML page for a
// good while after a deploy - not "broken", just silently mismatched (e.g.
// old JS querying a class name a newer HTML template renamed). no-cache
// still allows the browser to keep a local copy, it just requires
// revalidating it with the server (a cheap conditional GET) before ever
// using it, so a deploy always takes effect on the very next load.
const NO_CACHE = 'no-cache';

app.get('/', (req, res) => res.type('html').set('Cache-Control', NO_CACHE).send(homepageHtml));

// The admin dashboard lives at its own path (not '/') so the site's actual
// homepage can be a genuine public page describing the app rather than
// nothing but a login form. The login form itself lives at yet another path
// (not folded into the dashboard) so it's a real page of its own rather than
// a view swapped in by client-side JS.
app.get(['/dashboard', '/dashboard/'], (req, res) => res.type('html').set('Cache-Control', NO_CACHE).send(dashboardHtml));

// The admin panel, for the site admins in ADMIN_ACCOUNT (its API checks).
app.get(['/admin', '/admin/'], (req, res) => res.type('html').set('Cache-Control', NO_CACHE).send(adminHtml));

app.get(['/login', '/login/'], (req, res) => res.type('html').set('Cache-Control', NO_CACHE).send(loginHtml));

app.get('/privacy.html', (req, res) => res.type('html').set('Cache-Control', NO_CACHE).send(privacyHtml));

// The status page is Upptime's own site on GitHub Pages (see
// bobchomp/rtmpwebplayer-status), so it stays reachable when this server
// isn't; /status just points there for old links. Production-only - it
// reports on production's endpoints, not the dev stack.
const STATUS_PAGE_URL = 'https://status.stream.rossmackenzie.co.uk';
if (!IS_DEV_SITE) {
  app.get(['/status', '/status/'], (req, res) => res.redirect(302, STATUS_PAGE_URL));
}

app.use(express.static(PUBLIC_DIR, { setHeaders: (res) => res.set('Cache-Control', NO_CACHE) }));

geoip.ensureDatabase();

const PORT = process.env.PORT || 4000;
const server = app.listen(PORT, () => console.log(`Backend listening on :${PORT}`));
// A whole request may take up to 30 minutes (Node's default is 5): a
// 500 MB upload to Find the viewer on a slow connection. A stalled upload
// is ended much sooner (findUploads.js).
server.requestTimeout = 30 * 60 * 1000;

// Stopping (a deploy, or docker stop): save what's held in memory first.
['SIGTERM', 'SIGINT'].forEach((signal) => {
  process.once(signal, () => {
    try { require('./viewing').flush(); } catch (err) { console.error('Saving viewing records:', err.message); }
    try { require('./plays').flushNow(); } catch (err) { console.error('Saving plays:', err.message); }
    try { require('./streamWatch').stopAll(); } catch (err) { console.error('Saving the stream state:', err.message); }
    process.exit(0);
  });
});
// Signed Tokens: the stream checks and live events (streamWatch.js,
// clubEvents.js), and searches waiting to run (findUploads.js).
require('./streamWatch').startWatching();
require('./clubEvents').startSending();
require('./findUploads').startQueue();
require('./versionClock').start();

// Emails the site admins if the disk gets nearly full (health.js).
require('./health').startDiskCheck();
