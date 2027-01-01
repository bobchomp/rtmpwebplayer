# RTMP Web Player

Self-hosted live streaming stack: create a channel, get an RTMP URL + stream
key to paste into Restream (or any RTMP-capable encoder), and get back an
`<iframe>` embed you paste into your own website. The embed automatically
shows an offline placeholder and switches to live video the moment you start
streaming - no page reload needed.

## How it works

```
Restream ──RTMP──▶ nginx-rtmp (ingest + HLS)
                          │
                          │ on_publish / on_publish_done webhooks
                          ▼
                     backend (Express)
                       - admin dashboard (create/manage channels)
                       - proxies HLS playback by public channel id
                         (the RTMP stream key never reaches a browser)
                       - serves the embeddable player page
                          ▲
                          │ HTTPS (via Caddy, auto-TLS)
                          │
                    your website's iframe embed
```

- **rtmp/** - nginx compiled with the RTMP module. Accepts RTMP publishes on
  port 1935, remuxes to HLS internally. Only reachable by the backend, never
  exposed to the internet directly.
- **backend/** - Node/Express app: admin dashboard, channel API, RTMP
  webhook handlers, HLS reverse proxy, and the embed player page.
- **caddy/** - reverse proxy that terminates HTTPS automatically (Let's
  Encrypt) and forwards everything to the backend.

### Security note on stream keys

Each channel has a secret stream key (used only to *publish*, i.e. what you
put into Restream) and a public channel id (used in the embed code). The
embed page and all public URLs only ever reference the channel id - the
backend looks up the real stream key server-side to fetch HLS segments, so
the secret key is never visible in page source, network requests, or embed
code. Regenerating a channel's key immediately invalidates the old one.

## 1. Prerequisites

- A Linux server (VPS) with Docker and Docker Compose installed, and root/
  sudo access. A $5-6/mo droplet (DigitalOcean, Hetzner, Linode, etc.) is
  enough - see cost notes below.
- A domain name with an A record pointed at the server's IP (needed for
  automatic HTTPS via Caddy). You can test locally without one first.
- Ports open on the server's firewall: **1935/tcp** (RTMP ingest), **80/tcp**
  and **443/tcp** (dashboard + player, HTTPS).

## 2. Configure

```bash
cp .env.example .env
```

Edit `.env`:

- `PUBLIC_HOST` - your domain (e.g. `stream.example.com`), or the server's
  IP for local testing without HTTPS.
- `AUTH0_DOMAIN` / `AUTH0_CLIENT_ID` / `AUTH0_CLIENT_SECRET` / `AUTH0_CALLBACK_URL`
  / `ADMIN_ACCOUNT` - your dashboard login, via Auth0 rather than a local
  password - see "Setting up Auth0 login" below for how to get these.
- `SESSION_SECRET` / `WEBHOOK_SECRET` - generate each with:
  ```bash
  openssl rand -hex 32
  ```

### Setting up Auth0 login

The dashboard has no password of its own - logging in means signing in
through [Auth0](https://auth0.com) (a free-tier identity provider), which
confirms who you are; the app then checks that email is in its user list
before letting you in. This means your actual login security (2FA, breach
detection, etc.) is whatever Auth0 - or the Google/GitHub/etc. account you
sign in with through it - provides, rather than a password this app has to
protect on its own.

1. Sign up for a free account at [auth0.com](https://auth0.com) and create
   a tenant (Auth0's term for your own workspace) - any name/region is fine.
2. In the Auth0 Dashboard: **Applications → Applications → Create Application**.
3. Name it anything (e.g. "RTMP Web Player"), and choose **Regular Web
   Applications** as the type - not Single Page App or Native. This matters:
   a Regular Web App gets a confidential client secret and uses the
   Authorization Code flow, which is what this server-rendered app expects.
4. Open the new application's **Settings** tab and note down the **Domain**,
   **Client ID**, and **Client Secret** - these become `AUTH0_DOMAIN`,
   `AUTH0_CLIENT_ID`, and `AUTH0_CLIENT_SECRET` in `.env`.
5. Further down the same Settings tab, under **Application URIs**, set:
   - **Allowed Callback URLs**: `https://<PUBLIC_HOST>/auth/callback`
   - **Allowed Logout URLs**: `https://<PUBLIC_HOST>/login`
   (add the dev-site versions too if you're using one - see "Dev/staging
   deployment" below)
6. Click **Save Changes**.
7. Under the application's **Connections** tab, enable however you'd like to
   sign in - Auth0's own Username-Password-Authentication database
   connection is enabled by default, or you can enable a Google/GitHub
   social connection instead if you'd rather not create a separate password
   at all.
8. Set `ADMIN_ACCOUNT` in `.env` to the email address you'll sign in with
   (comma-separate several). These are the site admins: they get an
   account the first time they sign in, and can open the admin panel at
   `/admin` to add everyone else (see "Accounts" below). This is the real
   gatekeeper - Auth0 only confirms an email is genuinely yours (via
   `email_verified`), this app is what decides that email is allowed in at
   all. Anyone else who successfully authenticates through Auth0 (a
   different Google account, a new Username-Password signup, etc.) gets
   rejected unless a site admin has added them.

### Accounts

Each user belongs to an organisation, and each organisation is its own,
fully separate account. An account only ever sees its own channels, and the stats, exports and
YouTube/Facebook connections that belong to them - another account's channels
don't appear anywhere, and asking for one by its ID gets "not found". The
dashboard footer shows which account you're signed in as. Embed players,
share links and RTMP ingest are public per channel and work the same for
every account.

To add someone, a site admin opens **Users → Add user** in the admin panel
at `/admin`, picks or creates their organisation, and can create their
Auth0 login there too (with a password, or a link for them to choose their
own, which the app can email to them - see `RESEND_API_KEY` in
`.env.example`). A new organisation starts empty. Disabling a user in the
admin panel signs them out at once and keeps their data. **Sign out
everywhere** in a user's window ends all their sign-ins but lets them sign
in again.

The admin panel also has:

- **Problems** (top of Users): YouTube and Facebook outputs whose last try
  failed. One drops off the list once it works again or is switched off.
- **Server**: free disk space, the deployed commit (written by `deploy.sh`
  to `backend/src/version.json`), how long the app has been running, and
  whether email and Auth0 are set up. The site admins are emailed, at most
  once a day, while the disk is under 10% free.
- **Emails**: every email the app has sent and whether Resend accepted it,
  kept for 12 months in `data/emails.json` (not the email's text).
- **Announcement**: a message at the top of every user's dashboard, with an
  optional last day and a choice of whether users can close it.

Installs from before the user list existed had an `ADMIN_EMAIL` setting;
its accounts were moved into the user list automatically, and it's no
longer used.

## 3. Run it

```bash
docker compose up -d --build
```

First build compiles nginx from source (a couple of minutes). After that:

- Dashboard: `https://<PUBLIC_HOST>/dashboard` once DNS + Caddy are working
  (the backend's own port 4000 only listens on the server's loopback
  address - see "Production security checklist")
- RTMP ingest: `rtmp://<server-ip-or-domain>:1935/live`

Log in, click **Create channel**, give it a name. You'll get:

- An **RTMP URL** (shared across all channels: `rtmp://<host>:1935/live`)
- A **stream key** (unique per channel, secret)
- An **embed code** you can copy straight into your website (the channel
  page's **Website HTML** button)

## 4. Point your encoder at it

Click into the channel you just created. Its detail page opens with a
**"Connect your encoder"** panel (this is what shows whenever the channel
isn't live) - copy the **RTMP URL** and **stream key** shown there straight
into your encoder (OBS, vMix, or a service like Restream if you're using
one as a relay). There's no separate username/password to configure - the
stream key itself is the secret.

The moment your encoder starts pushing, that panel is replaced by a real
live preview of the stream right there in the dashboard, and the channel
flips to "live" for anyone viewing the embed too.

### A smaller version for slow connections (optional)

A channel can take a second, smaller stream from the encoder alongside the
main one, for viewers whose connection can't keep up. Each viewer's player
moves between the two by itself, and moves back up once their connection
recovers. The server doesn't re-encode anything: it only packages what
arrives, so this costs it almost nothing. Making the smaller version live
on the server would need far more CPU than a small droplet has.

1. Turn on **Settings → Smaller version → Accept a smaller version** for the
   channel. It's off unless switched on, and only channels with it on accept
   one.
2. **Connect your encoder** then shows a second key: the stream key followed
   by `-low`.
3. In the encoder, add a second output to the same RTMP URL with that key:
   1280 × 720, about 2,500 kbps, with the same keyframe interval as the main
   stream (2 seconds). OBS needs a plugin for a second output (such as
   Multiple RTMP outputs or Aitum Multistream); vMix can send a second
   stream itself. Start it with the main stream.

Only the main stream makes the channel live and feeds the outputs (YouTube,
Facebook, the audio player). **Stream health** shows whether the smaller
version is arriving. If it stops mid-stream, viewers on it move to the main
stream within a few seconds.

The two streams reach the server as separate connections, and each one's
timestamps start from zero when it connects, so the same moment has
different timestamps in each. To line them up, the server notes when each
piece of each stream arrives, works out what clock time each stream's
timestamps stand for, and marks every piece in both playlists with the time
it starts at (`#EXT-X-PROGRAM-DATE-TIME`). The player matches pieces across
the two by that time, so moving between them doesn't skip or repeat
anything. Players are offered the smaller version about 25 seconds after it
starts arriving, once those times are known; until then they get the main
stream alone. How closely the two line up depends on both outputs leaving
the encoder together: in testing they were within about 0.1 seconds. After a backend restart, a smaller version
that was already arriving is only offered again once the encoder reconnects
it.

## 5. Embed the player

Click **Website HTML** on the channel page and paste the code into your
website's HTML, e.g.:

```html
<iframe
  src="https://stream.example.com/embed/<channel-id>"
  style="width:100%;aspect-ratio:16/9;border:0;"
  allow="autoplay *; fullscreen *"
  allowfullscreen
  loading="lazy">
</iframe>
```

It shows your default offline placeholder (or a custom cover image you
upload per-channel from the dashboard) until you go live, then switches to
the video automatically. Viewers can unmute/control playback with the
native video controls (it starts muted so autoplay isn't blocked by
browsers).

### Audio player

Add an **Audio player** to a channel with **+ Add output** for a slim bar
that plays the stream's sound only, for people who want to listen rather
than watch. Like other outputs it has its own switch and can be deleted.
Its code is under **Website HTML**:

```html
<iframe
  src="https://stream.example.com/embed/<channel-id>/audio"
  style="width:100%;height:80px;border:0;"
  allow="autoplay *"
  loading="lazy">
</iframe>
```

While it's added and switched on, the RTMP server's `relay-start.sh` runs one more ffmpeg per
live stream that takes only the sound, re-encodes it to 128 kbps AAC and
writes a separate HLS stream to `/tmp/hls-audio/<stream key>/`, served at
`/live/<channel-id>/audio/`. That's about 1 MB a minute per listener,
against 30-60 MB for video. It follows the channel's Your website choice:
open with HTML, or with Signed Tokens needing its own token: the same claims
plus `"media": "audio"` (`/embed/<channel-id>/audio?token=...`). Video tokens
don't open it and audio tokens don't open the video; a member allowed both
gets two. Blocked countries apply too.
Listeners are counted separately, as **Audio** in Stats and "listening" on
the channel page.

### Restricting embedding to your own site(s)

By default the embed is playable anywhere - anyone who copies the
`<iframe>` code, or even just the raw `/live/...` video URLs, can put your
stream on their own site. To lock this down, set in `.env`:

```
ALLOWED_EMBED_DOMAINS=yourdomain.com,www.yourdomain.com
```

and restart (`docker compose up -d --build`). This enforces the
restriction two ways - the same mechanism behind YouTube's own "restrict
embedding to certain domains" setting:

- The embed page sends a `Content-Security-Policy: frame-ancestors` header,
  so browsers refuse to render your `<iframe>` at all on any site not
  listed - stops someone copy-pasting your embed code onto their own page.
- The video proxy checks the `Referer` header on each request, so someone
  bypassing the iframe entirely (building their own player pointed
  directly at your `/live/...` URLs) gets blocked too.

Leave it unset to keep the original open-embed-anywhere behavior.

Separately from which sites are allowed to embed it, the embed page also
refuses to open as a direct, top-level page at all - someone pasting the
`/embed/<id>` URL straight into their browser's address bar just gets
"Access denied" (deliberately not redirected to the Public Link output,
even if this channel has one enabled - that link is something you hand out
yourself, not something a blocked embed visit should expose on your
behalf). This is on unconditionally, regardless of `ALLOWED_EMBED_DOMAINS` -
it's a separate check based on the
`Sec-Fetch-Dest` header browsers send (which a page's own JavaScript can't
forge, unlike `Referer`), so it can't be worked around by just spoofing a
referrer. It's still a best-effort browser signal rather than a guarantee -
a small number of older browsers or non-browser clients don't send it at
all, and those requests are allowed through rather than blocked, the same
fail-open philosophy as the `Referer` check above.

## Scaling to many concurrent viewers (Cloudflare CDN)

The backend's HLS proxy is lightweight, but if you expect many concurrent
viewers (dozens to hundreds+), put Cloudflare's free CDN in front of your
domain (proxied/orange-cloud DNS). HLS playback is just small chunked files
over plain HTTPS, so Cloudflare can cache and fan them out to every viewer
without your origin server serving each one directly. This keeps your VPS
bill flat regardless of audience size. Steps:

1. Add your domain to Cloudflare, point the A record at your server with
   the proxy (orange cloud) enabled.
2. Set Cloudflare's SSL mode to "Full (strict)" - Caddy's automatic cert
   makes this straightforward.
3. Add a Cache Rule matching **URI Path starts with `/live/`**, set to
   "Eligible for cache" (not the paid Cache Reserve add-on - the free,
   standard Cache Rules feature is all that's needed here). It'll respect
   the origin's `Cache-Control` headers, which the backend already sets to
   short lifetimes appropriate for live segments.
4. Set `RTMP_PUBLIC_HOST` in `.env` to your server's raw IP address (not
   the domain). Cloudflare's free plan only proxies standard web ports
   (80/443), not RTMP's port 1935 - so Restream must keep connecting via
   the IP directly, and this setting makes the dashboard display that IP
   as the RTMP URL instead of the (now-proxied) domain. `PUBLIC_HOST` stays
   as your domain for everything else (embed links, HTTPS).

With a CDN in front, the first few seconds after an encoder connects can be
unreliable (nginx hasn't written a real HLS segment yet, and the very first
requests through a CDN can take a little longer to settle) - see
`LIVE_DELAY_MS` below for how the app avoids showing "live" during that
window.

### Load testing against the real server

`load-test.js` simulates many concurrent viewers against a real,
running instance (production or dev) - not full video playback, but the
same request pattern a real embed player makes (status polling, manifest +
segment fetches, heartbeat pings), which is what actually stresses the
backend and CDN. Run it from your own computer, not the droplet itself, and
have a real (or looping test) stream live on the target channel first.

Log into the dashboard and open **Stream Test** (in the footer) - it has a
download button for the script plus the same instructions below. (Behind
the admin login deliberately, since it's real traffic against the live
site.) It lives at `backend/src/downloads/load-test.js` in the repo.

```bash
node load-test.js
```

It'll ask for the channel ID, viewer count, duration, and ramp-up one at a
time (the site itself is hardcoded to production, no need to type it). To
skip the prompts - e.g. for scripting - pass them as flags instead:

```bash
node load-test.js --channel <channel-id> --viewers 400 --duration 180 --ramp 30
```

Add `--url <base-url>` to point it at somewhere other than production (e.g. dev).

See the comment at the top of the script for the full details, including
why it deliberately doesn't download whole video segments, and a heads-up
that the heartbeat pings will show up in that channel's real Stats page.

## Status page

The public status page is **https://status.stream.rossmackenzie.co.uk** -
Upptime's own status site, built and hosted entirely outside this app from
[bobchomp/rtmpwebplayer-status](https://github.com/bobchomp/rtmpwebplayer-status)
on GitHub Pages, so it stays up even when the droplet doesn't. The homepage
footer and the dashboard's Status button link there, and
`stream.rossmackenzie.co.uk/status` redirects there for older links
(production only - it reports on production's endpoints).

[Upptime](https://upptime.js.org) runs as GitHub Actions in that repo: it
checks the Website, Dashboard and Live Streaming (RTMP ingest) every 5
minutes, commits the results as git history, opens/closes a GitHub Issue per
incident, and rebuilds the site. Its look (colours, fonts, logo) comes from
`assets/rtmpwebplayer-theme.css` and the `status-website` section of
`.upptimerc.yml`; the intro links to DigitalOcean's and Cloudflare's own
status pages for the providers this runs on.

To change what's monitored, edit `.upptimerc.yml` in that repo (a push to it
re-triggers the Setup CI workflow automatically). Note the RTMP ingest check
points at the droplet's raw IP, not the Cloudflare-proxied hostname -
Cloudflare only forwards HTTP(S), so a TCP check against the proxied
hostname on port 1935 would falsely report down.

The site's DNS record (`status.stream` CNAME to `bobchomp.github.io`) must
stay **DNS only** in Cloudflare: Cloudflare's free certificate doesn't cover
a second-level subdomain like this one, and GitHub Pages issues its own
certificate for it.

## Cost estimate

| Item | Notes | Cost |
|---|---|---|
| VPS | 1-2 vCPU / 1-2GB RAM is enough (remux only, no transcoding) | ~$5-12/mo |
| Cloudflare CDN | Free tier | $0 |
| Domain | If you don't already have one | ~$10-15/yr |

## Local testing without a domain

Set `PUBLIC_HOST=localhost` (or your machine's LAN IP) in `.env` and skip
Caddy - hit the backend directly at `http://localhost:4000` from the same
machine (it's bound to loopback only, so not from other devices). You can test
RTMP publishing with `ffmpeg`:

```bash
ffmpeg -re -i some-video.mp4 -c copy -f flv rtmp://localhost:1935/live/<stream-key>
```

Then open `http://localhost:4000/embed/<channel-id>` to watch it.

## Managing channels

The dashboard's channel list is a simple picker - click a channel to open
its detail page, laid out like Restream's own dashboard: what's actually
streaming on the left, the outputs it fans out to on the right.

- **Left panel**: shows "Connect your encoder" (RTMP URL + stream key) when
  offline, or a real live preview of the stream once you're live.
- **Regenerate key**: rotates a channel's stream key immediately; update
  whatever's pushing to it with the new key. Useful if a key ever leaks.
- **Delete channel**: removes it, its uploaded images, and any custom
  outputs. The embed URL for that channel stops working.
- **Cover/thumbnail images**: at the bottom of the detail page - upload as
  many as you like to each gallery, click one to make it active. PNG/JPEG/
  WebP, up to 5MB each.

## Outputs: relaying to other platforms

The right panel on a channel's detail page lists everywhere that channel's
stream goes:

- **Your Website** - the embed player itself (see above). On by default;
  switching it off makes the embed player look offline to visitors (cover
  image, no video) even while you're streaming, so it doesn't look broken.
  The channel's owner still sees the stream, so the dashboard preview keeps
  working, and the Public Link is unaffected. Done by telling the embed's
  status poll the channel isn't live and refusing its video requests (see
  `embedHiddenFor()` in `embedSecurity.js`). Stored as `embedEnabled` - a deliberately new
  field, since an earlier toggle (`websiteEnabled`) was removed after it
  was left off by mistake, and old `websiteEnabled: false` values may still
  be on disk. The player's
  pause/play control is always greyed out (never hidden) once playback
  starts, so there's no way for a viewer to stop it from there - volume
  and fullscreen are unaffected, and the initial "click to watch" button
  still works as normal.
- Everything else - custom RTMP destinations and the Public Link - is added
  via the **+ Add output** button and shows up in the same list below "Your
  Website", each with its own on/off toggle and a Delete button. A channel
  can have up to 10 outputs, so you can relay to several custom RTMP
  destinations at once.
  - **Custom RTMP**: picking this in the popup asks for a name, RTMP URL,
    and stream key (the same fields Restream or any platform gives you for
    a "custom RTMP" destination - Twitch, Facebook, another server, etc).
  - **Public Link**: adds a direct, shareable watch link for this channel
    (`/watch/<channel-id>/<random-token>`) - the same player as the embed,
    just full-page instead of in an iframe, for pasting into WhatsApp,
    email, etc. It's added instantly (no form to fill in) and
    there's only ever one per channel; the link itself is never shown on
    screen (it's a real access-control secret, not just a page address) -
    click **Copy link** on its row any time to grab it. A different sharing
    channel from "Your Website" above, not embedding on your own site.
    Unlike every other link in this app, it deliberately refuses to render
    inside anyone else's `<iframe>` (sends `X-Frame-Options: DENY` and a
    `frame-ancestors 'none'` CSP), so it can't be passed off as someone
    else's embedded content - only opening it directly works. The random
    token in the URL means the channel id alone (which is also visible in
    the embed code) isn't enough to reach it - there's no "Regenerate"
    button, but deleting the output and adding a new one issues a fresh,
    unguessable link and immediately invalidates the old one.

### Direct YouTube output

**+ Add output → YouTube** signs in with Google and connects a YouTube
channel to that app channel - no stream key to copy. Each time the channel
goes live, the app creates a YouTube broadcast with its title, description
and the privacy chosen on the output (Public/Unlisted/Private), sets the
channel's active **Live thumbnail** as its thumbnail (converted to a 1280px
JPEG; needs a phone-verified YouTube channel), and relays the stream to it.
YouTube starts the broadcast itself when the video arrives. When the stream
stops, the app ends the broadcast 15 seconds later (or deletes it if it never
went live) instead of waiting minutes for YouTube to notice; reconnecting
within those 15 seconds carries on in the same broadcast. Saving a new title or
description, or picking a different Live thumbnail, while live updates the
broadcast. The output's status line shows
what happened, with a link to the broadcast while live. Switching the output
on mid-stream starts a broadcast within a few seconds; switching it off
stops sending and ends the broadcast 15 seconds later (switching back on
within that time carries on in the same one). The same goes for Facebook,
and custom RTMP outputs start and stop mid-stream too.

How it works: the output keeps one reusable YouTube stream (a fixed ingest
URL/key, created on first use). On publish (or when switched on mid-stream,
see `liveOutputs.js`), the output gets a fresh `session` id and `youtube.js`
creates and binds a new broadcast; `/relay-targets` only lists the YouTube
target once that's done. `relay-start.sh` checks `/relay-targets` every 3
seconds for the whole stream, starting relays for outputs that appear and
stopping ones that disappear. The Google refresh
token is kept in `db.youtubeTokens[outputId]`, never on the output, so it
never reaches the browser; deleting the output deletes it.

One-time Google Cloud setup (one project serves both sites):

1. At [console.cloud.google.com](https://console.cloud.google.com), enable
   the **YouTube Data API v3**.
2. **Google Auth Platform**: Audience External; Branding with the home page,
   `/privacy.html` and `rossmackenzie.co.uk` as authorised domain (no logo -
   a logo forces Google's review); Data access scope `.../auth/youtube`.
3. **Clients → Create client**, Web application, with redirect URIs
   `https://stream.<domain>/api/youtube/callback` and
   `https://dev.stream.<domain>/api/youtube/callback`.
4. **Audience → Publish app** (In production). In Testing mode Google expires
   the connection every 7 days. Without Google's review, signing in shows a
   one-time "Google hasn't verified this app" screen (Advanced → continue),
   and the project is capped at 100 users ever.
5. Set `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` and `GOOGLE_REDIRECT_URI`
   (that site's own callback URL) in each site's `.env`.

### Direct Facebook output

**+ Add output → Facebook** signs in with Facebook and connects one of your
Facebook **Pages** (Facebook only lets apps go live on Pages, not personal
profiles); if you manage several, the channel page asks which. Each go-live
creates a live video on the Page with the channel's title and description
and relays the stream to the one-off RTMPS address Facebook returns. Title or
description edits while live update it; 15 seconds after the stream stops
the app ends it (a reconnect within that carries on in the same live video).
There's no API for a live video's thumbnail, so that's set on Facebook.

It works like the YouTube output (`facebook.js`, same output shape - see
`platformOutputs.js` and `PLATFORMS` in `rtmpHooks.js`). The Page token is
kept in `db.facebookTokens[outputId]`; it doesn't expire, since it's issued
from a long-lived user token. The relay's ffmpeg must support `rtmps://`.

One-time Meta setup (one app serves both sites):

1. At [developers.facebook.com](https://developers.facebook.com), **Create
   App** with the **Manage everything on your Page** use case, and add the
   permissions `pages_show_list`, `pages_read_engagement` and
   `pages_manage_posts` (Page live video doesn't need `publish_video`).
2. **Facebook Login for Business → Settings**: Client and Web OAuth login
   and Enforce HTTPS on; Valid OAuth Redirect URIs
   `https://stream.<domain>/api/facebook/callback` and
   `https://dev.stream.<domain>/api/facebook/callback`. If the app has
   **Configurations**, create one (User access token; Pages; the three
   permissions) and use its ID as `FACEBOOK_CONFIG_ID`.
3. **App settings → Basic**: app domain, privacy policy URL and
   `/data-deletion.html` as the data deletion instructions URL.
4. Leave the app **Unpublished** (Development mode): it then works, without
   Meta's App Review, for anyone with a role on the app - its creator
   automatically; add others under **App roles**.
5. Set `FACEBOOK_APP_ID`, `FACEBOOK_APP_SECRET`, `FACEBOOK_REDIRECT_URI` (that
   site's own callback URL) and optionally `FACEBOOK_CONFIG_ID` in each
   site's `.env`.

### YouTube & Facebook views on the Stats page

For broadcasts made by the direct YouTube/Facebook outputs (not Restream),
`platformStats.js` records each one in `db.platformBroadcasts` and turns it
into Stats rows - so views are fetched for exactly that broadcast, with no
guessing which channel it belonged to:

- **Peak/Avg Live:** viewers watching right now are sampled every minute
  while live (YouTube `concurrentViewers`, Facebook `live_views`).
- **Views:** total views (live plus replay), fetched 10 minutes after the
  stream ends, then daily for a week, then weekly until five weeks after.
  **Refresh now** on the Stats page fetches them straight away.
- **YouTube by country:** one extra row per country (YouTube Analytics, a day
  or two behind). These add up to the total row (Country "All"), so the
  Template export counts only total rows.
- Deleting a row on the Stats page keeps it deleted through refreshes.

Needs, for YouTube: the **YouTube Analytics API** enabled in the Google Cloud
project and the `yt-analytics.readonly` scope added to Data access
(connections made before that need re-adding to get countries); for
Facebook: `read_insights` added to the Meta app and its Configuration (views
stay blank without it; streaming works either way).

## Viewer stats

Click **Stats** next to Log out to see who's watched each channel - one row
per viewer's watch session (starting playback again after a 30+ minute gap
counts as a new row; anything within that just updates "Latest Play"), with
Latest Play, Channel, Title and Description (whatever the stream's title and
description were set to at the time), Platform (Website, YouTube or
Facebook), Views, Type (Mobile/Desktop), IP Address, Country, Region,
City, and First Play. Filter by channel and/or date range (or click
**Today** to set both to today in one click), and export the
currently-filtered rows as a CSV, Excel, or PDF via the **Export** buttons.

While a channel is live, its detail page also shows a "N watching" pill
next to each output (website and Public Link from who's pinged in the last
90 seconds, YouTube and Facebook from their own live counts) - dashboard-only,
never shown or reachable on the public embed, watch page, or any public
route. Checking your own stream from the
dashboard doesn't count as a viewer or show up in the Stats history either.

Country/Region/City need an IP-to-location lookup, which is optional:

1. Sign up for a free account at
   [maxmind.com/en/geolite2/signup](https://www.maxmind.com/en/geolite2/signup).
2. Under your account, go to **My License Key** and generate one.
3. Set `GEOIP_LICENSE_KEY` in `.env` to that key and restart the backend.

The backend downloads MaxMind's free GeoLite2 City database on startup (and
refreshes it weekly to keep boundaries current) - no key means those three
columns just stay blank; everything else on the Stats page works either way.

### Older rows imported from Restream

Before the direct YouTube/Facebook outputs, YouTube and Facebook view
counts were imported from Restream. That import has been removed; rows it
already brought in stay in the stats like any other.

## Signed Tokens (members-only streams)

For a stream only paying members should see, such as a club's TV service,
switch a channel's **Your website** output from **HTML** to **Signed Tokens**.
The player then only plays for people the club's own website lets in.

To try it before the club site is built, use **Try a test token** under
**Signed Tokens → Manage**: it makes a 2-hour token for viewer
`dashboard-test` (video or audio) and opens the player right there. A player
opened with a token is checked as a viewer, even when you're signed in, so it
shows exactly what a member would see.

How it works:

- The club site's server checks a member has paid, then signs a short
  **token** (a JWT, HS256) with a secret shared with this app, and puts it in
  the player link: `https://<this site>/embed/<channel id>?token=<token>`.
- The token holds `sub` (the club's member ID), `ch` (the channel ID) and
  `exp` (Unix seconds), and optionally `iat` (Unix seconds; `exp` may be at
  most 12 hours after it, or after now without it), `match` (a name for
  the Stats page) and `match_id` (the club site's fixed ID for the match,
  which Stats and viewing records group by). The club site only calls this
  app for viewing records, Find the viewer and the stream's status.
- The player only opens with a valid token, inside the club site's domains.
  Its status checks and playlist need the token too; video pieces carry a
  per-broadcast code instead, so Cloudflare can still cache them.
- **One device at a time:** opening the stream on a new device stops it on the
  old one, which explains why and offers **Watch here instead**. Sessions are
  kept in memory, so after a restart the first device to check in carries on.
- A refused viewer sees the club's message and a link to the club site. The
  Public Link is hidden and refused for these channels. The owner's dashboard
  preview needs no token.

Set up on the **Signed Tokens** page (in the header once a channel uses the
mode): copy each channel's ID, create the signing secret (shown once), and add
the club site's domains, link and message. The page also has instructions and
a code sample for the club's developer. The secret can't be replaced or
deleted while one of these channels is live or starting.

On the **Stats** page these viewers show one row per member per match, with
**Viewer ID** and **Match** columns (in the exports too). Rows are grouped by
`match_id`, else by `match`, else by broadcast. No IP address is kept for
them (the column says "Not kept"): the viewer ID already says who it was, and
the country, region and city are still worked out and kept.

### Viewing records (refund decisions)

Each time a member's player opens with a valid token, it records one
**session** (`viewing.js`): when it opened and first and last played, real
time playing (the picture or sound moving forward; pauses, freezes and the
thumbnail don't count), how long it took to start, freezes after it started,
errors, the device (`iPhone, Safari`) and why it ended (`closed`,
`other_device`, `expired`, `stream_ended`, `error`, `lost_contact`).

- The player (`public/viewing-tracker.js`) posts running totals to
  `/api/viewing/checkin` every 15 seconds, when hidden, and with
  `sendBeacon` as the page closes. Totals never go down or grow faster than
  real time. Its session ID, not the token, identifies it, so the final
  totals still arrive after the token runs out.
- As a cross-check the browser can't change, the server also counts how long
  it saw each session fetch the playlist (`server_seen_seconds`).
- Each broadcast's start and finish are kept too, so a match shows the gaps
  when the incoming stream dropped.
- Stored in `data/viewing/` (one file per month), written every 5 seconds
  and when the app stops, so a restart keeps them.
- The club site's server reads one member's records with
  `GET /api/viewing/<channel id>?viewer=<sub>` and a short-lived **stats
  token** (`{"scope":"stats:read","iat","exp"}`, at most 5 minutes, signed
  with the same secret). Player tokens are refused there, and stats tokens by
  the player. 60 requests a minute per account.
- `GET /api/viewing/<channel id>/matches` (same token) adds up every
  member's sessions for each match: members, how many never got it playing,
  freezes, errors, how sessions ended and the 10 worst affected. The same
  summaries are under **Matches** on the dashboard page below.
- `POST /api/viewing/<channel id>/find` (same token) takes pictures or a
  clip of a leaked recording and says which member's player it came from,
  like **Signed Tokens → Find the viewer**. The server reads them with
  ffmpeg (PNG, JPEG, WebP, MP4, MOV, MKV and WebM only, checked from the
  file's first bytes) and deletes them straight away. 20 searches an hour
  per account, 2 at once on the server.
- For clips too big to go through Cloudflare (100 MB), the admin's browser
  can send them straight to the **upload address**, `upload.<PUBLIC_HOST>`
  (`UPLOAD_HOST` overrides it), with a single-use **upload token**
  (`{"scope":"find:upload","ch","jti","iat","exp"}`, at most 15 minutes):
  `POST /api/viewing/<channel id>/find/uploads` (`findUploads.js`). Up to
  12 files, 200 MB each and 500 MB in all; CORS for the club site's domains
  only; the token, domain, hourly limit, size and free disk space are checked
  before anything is read, 2 uploads arrive at once at most, and an upload
  that stalls for 30 seconds is ended. The search waits while any channel is
  live or connected, then runs at the lowest priority, one at a time. The
  club site's server collects the result with a stats token from
  `GET /api/viewing/<channel id>/find/<search id>` (`queued`, `reading`,
  `done` or `failed`). Files are kept in `data/find-uploads/` only until
  they're read (a search still waiting after 24 hours is failed and its files
  deleted), and a result for an hour after the search finishes.

  The upload address must skip Cloudflare: in Cloudflare's DNS, add an **A**
  record for `upload.<your host>` (and `upload.dev.<your host>` for dev)
  pointing at the server, with the proxy **off** (grey cloud, "DNS only").
  Caddy (`caddy/Caddyfile`) gets its certificate and passes on only the
  upload request (and its `OPTIONS` check), 510 MB at most; anything else
  there is 404, in Caddy and again in the app (`uploadHost.js`).

### Live events and stream checks

`streamWatch.js` watches each live Signed Tokens channel every 2 seconds:
the RTMP server's stats for data arriving and the bitrate, and a low-priority
ffmpeg (`streamCheck.js`, nice 19, one thread) reading only keyframes from
the internal HLS, scaled to 64×36, and the sound at 8 kHz. That's about 1% of
one CPU core per channel. From those it works out the state (`offline`,
`live`, `dropped` after 10 seconds without data, back after 5) and four
checks: `no_sound` (20 s), `black_picture` (15 s), `frozen_picture` (30 s)
and `weak_connection` (30 s). The picture checks need a 2-second keyframe
interval in the encoder; the state is kept in `data/stream-watch.json` so a
restart doesn't resend events.

- `GET /api/viewing/<channel id>/status` (stats token, its own 60 a minute)
  returns all of it.
- If **Signed Tokens → Manage → Live events** has an address, each change is
  POSTed to it as JSON (`clubEvents.js`): `stream.started`,
  `stream.dropped`, `stream.recovered`, `stream.ended`,
  `stream.problem_started`, `stream.problem_cleared`, and `test`. Each is
  signed (`RWP-Signature: t=…,v1=…`, HMAC-SHA256 of `rwp-event.<t>.<body>`
  with the signing secret, and the previous secret too while it still
  works), tried again after 5 s, 15 s, 1 min, 5 min and 15 min, and sent in
  order. The address must be https and resolve to a public address, which
  is checked again on every send (redirects aren't followed). It's stored
  encrypted, like the secret. Waiting events are kept in
  `data/club-events.json`.

### Messages from the player

The video and audio players (`public/player-messages.js`) tell the club
site's page what they're doing with `postMessage`: `{ source: "rwp-player",
version: 1, channel, media, state, since, error, muted }`, sent on a change,
every 15 seconds and when the page asks (`get_state`). They send only to the
page's exact origin (from `location.ancestorOrigins`, or the referrer in
Firefox), and only if it's https on one of the club site's domains. No token
or member ID is ever in them. The refusal page sends `refused` or `expired`.
- **Signed Tokens → Viewing records** shows those match summaries, looks up a viewer, deletes everything
  held for one viewer ID (viewing records and Stats rows), and sets how long
  records are kept (24 months unless changed; older ones are deleted
  automatically). Members are identified by `sub` only: no names, emails,
  IP addresses or locations, in viewing records or in Stats.

## Dev/staging deployment

The dev site at `dev.stream.rossmackenzie.co.uk` is a **completely separate
deployment** from production - its own folder on the server, its own git
checkout (the `dev` branch, not `main`), its own `docker-compose.yml`, its
own `.env`, its own data volumes. Nothing is shared with the production
folder except one thing: a Docker network (`caddy-shared`) that lets
production's Caddy instance still reach dev's backend container to serve
HTTPS for the dev domain, since running a second Caddy instance just for
that would mean a second set of certificates and more RAM used on a droplet
that's already budgeted tightly (see `docker-compose.yml`'s own comment on
that). Everything else - the app code, the data, whether it's even running
at all - is fully independent, including which commit it's on. Use it to
test changes without touching the live site, and without dev always having
to mirror exactly what's live in production.

### One-time setup

1. Create the shared network once: `docker network create caddy-shared`
2. In the **production** folder, pull the latest `main` (it now expects this
   network to exist - see `docker-compose.yml`'s `caddy` service) and
   redeploy: `git pull origin main && ./deploy.sh`
3. Clone a second, separate checkout for dev, on the `dev` branch:
   ```bash
   git clone -b dev https://github.com/bobchomp/rtmpwebplayer.git rtmpwebplayer-dev
   cd rtmpwebplayer-dev
   ```
4. Copy `.env.example` to `.env` and fill it in - same shape as
   production's, but every variable here is dev's own (no `DEV_` prefix
   needed, since this is already a dedicated file). `AUTH0_CLIENT_ID`/
   `AUTH0_CLIENT_SECRET` reuse the same values as production (same Auth0
   tenant) - just add this domain's own callback URL to its allowed
   redirect URIs, since the domain differs.
5. In Cloudflare DNS, add an **A record** for `dev.stream.rossmackenzie.co.uk`
   pointing at the same droplet IP as `stream.rossmackenzie.co.uk`.
6. `docker compose up -d --build`
7. Point your encoder at `rtmp://<droplet-ip>:1936/live` (note the different
   port from production's 1935) and visit
   `https://dev.stream.rossmackenzie.co.uk/dashboard` to manage it.

### PIN lock

Set `DEV_SITE_PIN` in dev's `.env` and the whole dev site asks for that PIN
before showing anything, Auth0 login included. Once entered, it's remembered
in that browser for 30 days. Five wrong tries locks an IP out for 15
minutes. Changing the PIN signs every browser out of the PIN. Leave it unset
for an open site. It only applies to the dev site, never production. The
only things that skip it are nginx-rtmp's internal webhooks, `/healthz`, and
the stylesheet/fonts/favicon the PIN page itself uses. That means dev embeds
on other websites show the PIN page too.

### Day to day

Both folders have their own `deploy.sh`; the dev folder also has
`toggle-dev.sh`/`start-dev.sh`/`stop-dev.sh`. `toggle-dev.sh` stops the
dev site if it's running, or starts it if it's stopped - whichever applies
(checking first whether dev is currently live, same as `deploy.sh`'s own
check, if it's about to stop it) - worth doing when you're not actively
testing something, since it's a full second copy of the backend and
nginx-rtmp using memory on a smaller droplet whether or not anyone's using
it. `stop-dev.sh`/`start-dev.sh` are there directly if you want one specific
direction rather than a toggle.

Since dev tracks its own `dev` branch independently, `git pull` in the dev
folder only brings in whatever's actually been merged to `dev` - not every
commit on `main` automatically. Once something's tested and ready for
everyone, merge it into `main` and deploy to production the normal way;
`dev` is a place to try things first, not something production gets
promoted *from* automatically.

### Deploying safely while something's live

`./deploy.sh` (in either folder) is a thin wrapper around
`docker compose up -d --build` that checks first whether any channel is
currently live, since rebuilding drops the RTMP connection and cuts the
stream. It always asks you to confirm before deploying - a plain "Would you
like to deploy?" if nothing's live, or a more pointed "Deploy anyway?"
naming the live channel(s) if something is. Pass `--force` to skip the
confirmation entirely (e.g. for a scripted/non-interactive deploy), or
service names to rebuild only specific ones, same as
`docker compose up -d --build` itself accepts:

```bash
./deploy.sh              # rebuild everything - asks first whether to include RTMP
./deploy.sh backend      # rebuild specific service(s) only
./deploy.sh --force      # skip every prompt entirely
```

A bare `./deploy.sh` (no service names) asks a second question before the
live check: whether to rebuild the RTMP ingest server too (`rtmp` in
production, `dev-rtmp` in dev), defaulting to no. That's deliberate -
rebuilding it drops the live connection, and with it every relay to
YouTube, Facebook and other outputs. Most deploys only touch application code
(`backend/`), so most of the time you want "no" here and only rebuild rtmp
when you've actually changed something under `rtmp/`. Naming services
explicitly (including `rtmp`/`dev-rtmp` itself) skips this question - you've
already made the call.

Running `docker compose up -d --build` directly still works exactly as
before and bypasses this check entirely - `./deploy.sh` only helps if it's
actually the command you reach for.

## Automated tests

`backend/test/` checks the rules most likely to hurt if they broke: which
player and stats tokens are accepted, the viewing records counting rules
(never going down, no time counted twice, lost contact, broadcast drops,
retention), the club site's endpoint and its errors, Stats keeping no IP
address for members, title quotes, live events (signatures, retries, the
drop timings against a stand-in RTMP server, private addresses refused), the
stream status, and direct uploads (the upload address answering nothing
else, CORS, single-use tokens, the queue waiting while something's live, and
the same answer as `POST /find`). Each test uses its own throwaway data
folder, so it never touches `backend/data`.

```bash
cd backend && npm ci && npm test
```

GitHub runs them on every push to `dev` and `main` (the **Tests** workflow,
`.github/workflows/tests.yml`); a red cross on a commit means one failed.

## Production security checklist

- The backend's port **4000** is published on `127.0.0.1` only, so the
  dashboard is only reachable from outside through Caddy's HTTPS. Keep it
  that way: a plain `"4000:4000"` mapping would expose it on the server's
  public IP over plain HTTP, and Docker's published ports bypass `ufw`, so
  a firewall rule on the host won't close it. To reach it directly from
  your own computer, use an SSH tunnel:
  `ssh -L 4000:127.0.0.1:4000 root@<server-ip>`, then `http://localhost:4000`.
- The app refuses to start if `SESSION_SECRET` is unset or still the
  example's `change-me`, since anyone who knows the secret can forge an
  admin login.
- Keep `AUTH0_CLIENT_SECRET` out of version control the same as any other
  secret in `.env` - it's what proves this app's server (not just anyone who
  knows your `AUTH0_CLIENT_ID`) is the one completing the login. Double
  check `ADMIN_ACCOUNT` is exactly the account you intend, and consider
  turning on multi-factor authentication for it in Auth0's dashboard under
  **Security → Multi-factor Auth**.
- `SESSION_SECRET` and `WEBHOOK_SECRET` should be long random values (the
  `openssl rand -hex 32` from step 2) and kept out of version control - copy
  `.env.example` to `.env` and never commit `.env`.

## Troubleshooting

- **Restream says the connection failed**: double check the RTMP URL
  includes `/live` and the stream key is copied exactly (no extra spaces).
  Confirm port 1935 is open in your server's firewall/security group.
- **Dashboard shows "live" but the embed shows offline / errors**: check
  `docker compose logs rtmp` for HLS write errors, and confirm the `rtmp`
  container's `/tmp/hls` volume has space.
- **Login fails**: the admin credentials come from `.env` - restart the
  stack (`docker compose up -d`) after changing them.
- **Caddy isn't getting a certificate**: your DNS A record must already
  point at the server before starting Caddy, and ports 80/443 must be
  reachable from the internet (not just your local network).

## License

Copyright (c) 2026-2027 Ross Mackenzie. All rights reserved. See [LICENSE](LICENSE).
The code may not be used, copied, modified or hosted without written
permission.
