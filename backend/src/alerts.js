// Problem alerts by email (see mailer.js): a YouTube or Facebook output that
// failed to start, or a connection that needs reconnecting. Sent to the
// site admins, at most once every 6 hours for the same problem, so a
// stream that keeps dropping and coming back doesn't flood the inbox.

const mailer = require('./mailer');

const REPEAT_AFTER_MS = 6 * 60 * 60 * 1000;
const lastSent = new Map(); // problem key -> time sent

function siteUrl() {
  return process.env.PUBLIC_HOST ? `https://${process.env.PUBLIC_HOST}` : '';
}

// Never throws: an alert that can't be sent is only logged, so it can't get
// in the way of the stream itself.
async function outputProblem({ channel, platform, message, reconnect }) {
  try {
    const to = mailer.alertRecipients();
    if (!mailer.isConfigured() || !to.length || !channel) return;
    const key = `${channel.id}|${platform}|${message}`;
    const now = Date.now();
    if (lastSent.has(key) && now - lastSent.get(key) < REPEAT_AFTER_MS) return;
    lastSent.set(key, now);

    const name = channel.name || channel.id;
    const site = siteUrl();
    await mailer.send({
      to,
      kind: 'alert',
      subject: reconnect ? `${platform} needs reconnecting: ${name}` : `${platform} didn't start: ${name}`,
      text: [
        reconnect
          ? `The ${platform} output on ${name} needs reconnecting, so the stream isn't going to ${platform}.`
          : `The ${platform} output on ${name} didn't start.`,
        `What ${platform} said: ${message}`,
        reconnect
          ? `To fix it, open the channel, delete the ${platform} output and add ${platform} again.`
          : 'The stream itself carries on, and your website keeps playing it.',
        site ? `Dashboard: ${site}/dashboard` : '',
        `You'll get this email at most once every 6 hours for the same problem.`,
      ].filter(Boolean).join('\n\n'),
    });
  } catch (err) {
    console.error(`[alerts] Couldn't send a problem alert: ${err.message}`);
  }
}

// The server's disk is nearly full (health.js checks it every 15 minutes).
// At most once a day while it stays low.
const DISK_REPEAT_MS = 24 * 60 * 60 * 1000;
let diskAlertAt = 0;

async function diskLow({ freePct, freeBytes }) {
  try {
    const to = mailer.alertRecipients();
    if (!mailer.isConfigured() || !to.length) return;
    if (Date.now() - diskAlertAt < DISK_REPEAT_MS) return;
    diskAlertAt = Date.now();
    const gb = (freeBytes / 1e9).toFixed(1);
    const site = siteUrl();
    await mailer.send({
      to,
      kind: 'alert',
      subject: `The streaming server is running out of disk space (${freePct}% free)`,
      text: [
        `The server has ${gb} GB (${freePct}%) of its disk left. If it fills up, streams stop working.`,
        'Old uploaded images, Docker images left over from earlier deploys, and backups are the usual things to clear.',
        site ? `Admin panel: ${site}/admin#/server` : '',
        'You\'ll get this email at most once a day while the disk stays low.',
      ].filter(Boolean).join('\n\n'),
    });
  } catch (err) {
    console.error(`[alerts] Couldn't send the disk space alert: ${err.message}`);
  }
}

module.exports = { outputProblem, diskLow };
