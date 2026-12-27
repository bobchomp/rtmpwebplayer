// The admin panel's bigger jobs: moving channels between organisations, and
// deleting a user (and, with the last member, their organisation's data).

const fs = require('fs');
const path = require('path');
const { readDb, writeDb } = require('./db');
const users = require('./users');
const plays = require('./plays');
const { audioOn } = require('./embedSecurity');

const UPLOADS_DIR = path.join(__dirname, '..', 'uploads');

function ownedChannels(db, org) {
  return Object.values(db.channels || {}).filter((c) => c.owner === org);
}

function isBusy(channel) {
  return !!(channel.isLive || channel.publishing);
}

// Moves channels (all of `from`'s when ids is null) with everything attached:
// outputs and their YouTube/Facebook connections (stored by output, so they
// come too), images, stream key, and Stats history. Returns { moved, notes }
// or { error }.
function moveChannels(from, to, ids) {
  if (from === to) return { error: 'They\'re already in that organisation.' };
  const db = readDb();
  if (!users.getOrg(db, to)) return { error: 'That user\'s organisation no longer exists.' };
  const channels = ownedChannels(db, from).filter((c) => !ids || ids.includes(c.id));
  if (ids && channels.length !== ids.length) return { error: 'Some of those channels aren\'t theirs any more. Reload and try again.' };
  const busy = channels.filter(isBusy);
  if (busy.length) return { error: `${busy.map((c) => c.name).join(', ')} ${busy.length === 1 ? 'is' : 'are'} live or starting. Move ${busy.length === 1 ? 'it' : 'them'} once the stream has finished.` };

  const notes = [];
  const movedIds = channels.map((c) => c.id);
  channels.forEach((c) => { c.owner = to; });
  Object.values(db.platformBroadcasts || {}).forEach((r) => { if (movedIds.includes(r.channelId)) r.owner = to; });

  // Signed Tokens settings belong to the organisation. Copied when the new
  // one has none (including the watermark key, so leaked recordings can
  // still be traced); otherwise the new owner's are kept.
  if (channels.some((c) => c.websiteMode === 'tokens')) {
    db.tokenSettings = db.tokenSettings || {};
    if (!db.tokenSettings[to] && db.tokenSettings[from]) {
      db.tokenSettings[to] = JSON.parse(JSON.stringify(db.tokenSettings[from]));
      notes.push('Signed Tokens settings copied');
    } else if (db.tokenSettings[to]) {
      notes.push('the new owner\'s Signed Tokens secret now applies, so the club site needs it');
    }
  }
  writeDb(db);
  plays.reassignChannels(movedIds, to);
  return { moved: channels.map((c) => c.name), notes };
}

function deleteChannel(db, channel) {
  (channel.coverImages || []).concat(channel.liveThumbnails || []).forEach((filename) => {
    const p = path.join(UPLOADS_DIR, filename);
    if (fs.existsSync(p)) fs.unlinkSync(p);
  });
  (channel.outputs || []).forEach((o) => {
    if (db.youtubeTokens) delete db.youtubeTokens[o.id];
    if (db.facebookTokens) delete db.facebookTokens[o.id];
  });
  delete db.channels[channel.id];
}

// Everything an organisation has: channels, Stats rows, YouTube/Facebook
// broadcast records, Signed Tokens settings, and the organisation itself.
function deleteOrgData(db, org) {
  ownedChannels(db, org).forEach((c) => deleteChannel(db, c));
  Object.keys(db.platformBroadcasts || {}).forEach((k) => { if (db.platformBroadcasts[k].owner === org) delete db.platformBroadcasts[k]; });
  if (db.tokenSettings) delete db.tokenSettings[org];
  if (db.orgs) delete db.orgs[org];
}

// What deleting a user involves, for the panel to show before confirming.
function deletePlan(userId) {
  const db = readDb();
  const user = users.getUser(db, userId);
  if (!user) return null;
  const others = users.allUsers(db).filter((u) => u.org === user.org && u.id !== user.id);
  const channels = ownedChannels(db, user.org);
  return {
    sharesOrganisation: others.length > 0,
    otherMembers: others.map((u) => u.email),
    channels: channels.map((c) => ({ id: c.id, name: c.name, busy: isBusy(c) })),
  };
}

// mode: 'move' (to toUserId's organisation) or 'delete'. Ignored when others
// share the organisation: then only the user goes. Returns { summary } or { error }.
function deleteUser(userId, { mode, toUserId }, actorEmail) {
  const db = readDb();
  const user = users.getUser(db, userId);
  if (!user) return { error: 'User not found.' };
  if (users.normaliseEmail(actorEmail) === user.email) return { error: 'You can\'t delete your own account.' };
  if (users.isSiteAdmin(user.email)) return { error: 'Site admins can\'t be deleted here; remove them from ADMIN_ACCOUNT first.' };
  const plan = deletePlan(userId);
  let summary;

  if (plan.sharesOrganisation) {
    summary = 'Removed from the organisation; its channels stay with the other members';
  } else if (mode === 'move') {
    const target = users.getUser(db, toUserId);
    if (!target) return { error: 'Choose who to move their channels to.' };
    if (target.id === user.id) return { error: 'Choose someone else to move their channels to.' };
    const moved = moveChannels(user.org, target.org, null);
    if (moved.error) return moved;
    summary = `${moved.moved.length} channel${moved.moved.length === 1 ? '' : 's'} moved to ${target.email}${moved.notes.length ? ` (${moved.notes.join('; ')})` : ''}, then the user was deleted`;
  } else if (mode === 'delete') {
    if (plan.channels.some((c) => c.busy)) return { error: 'One of their channels is live or starting. Delete this user once the stream has finished.' };
    summary = `Deleted with ${plan.channels.length} channel${plan.channels.length === 1 ? '' : 's'} and their stats`;
  } else {
    return { error: 'Choose whether to move or delete their channels.' };
  }

  const fresh = readDb();
  if (!plan.sharesOrganisation) deleteOrgData(fresh, user.org);
  delete fresh.users[user.id];
  writeDb(fresh);
  if (!plan.sharesOrganisation) plays.deleteByOwner(user.org);
  return { summary, email: user.email };
}

// Every channel that's live or starting, across the site.
function liveNow() {
  const db = readDb();
  return Object.values(db.channels || {}).filter(isBusy).map((c) => {
    const org = users.getOrg(db, c.owner);
    const members = users.allUsers(db).filter((u) => u.org === c.owner);
    return {
      id: c.id,
      name: c.name,
      title: c.title || '',
      status: c.isLive ? 'live' : 'starting',
      since: c.lastLiveAt || null,
      organisation: (org && org.name) || '',
      users: members.map((u) => ({ id: u.id, email: u.email, name: u.name })),
      // Website and Public Link viewers together; audio player listeners
      // apart.
      watching: (() => { const n = plays.countActiveViewers(c.id); return n.website + n['public-link']; })(),
      listening: audioOn(c) ? plays.countActiveViewers(c.id).audio : null,
      outputsOn: (c.outputs || []).filter((o) => o.enabled !== false).length,
    };
  });
}

const PLATFORM_NAMES = { youtube: 'YouTube', facebook: 'Facebook' };

// The admin panel's Problems tab: every switched-on output whose last
// attempt failed (it didn't start, needs reconnecting, or couldn't update
// its title or thumbnail). An output drops off once it works again, or is
// switched off or deleted.
function problems() {
  const db = readDb();
  const list = [];
  Object.values(db.channels || {}).forEach((c) => {
    (c.outputs || []).forEach((o) => {
      const s = o.lastStatus;
      if (o.enabled === false || !s || s.ok !== false) return;
      const org = users.getOrg(db, c.owner);
      const members = users.allUsers(db).filter((u) => u.org === c.owner);
      list.push({
        channelId: c.id,
        channelName: c.name,
        organisation: (org && org.name) || '',
        users: members.map((u) => ({ id: u.id, email: u.email, name: u.name })),
        platform: PLATFORM_NAMES[o.type] || o.name || o.type || 'Output',
        outputName: o.name || '',
        message: s.message || '',
        at: s.at || null,
        url: s.url || null,
        reconnect: /reconnect/i.test(s.message || ''),
      });
    });
  });
  return list.sort((a, b) => String(b.at).localeCompare(String(a.at)));
}

module.exports = { moveChannels, deletePlan, deleteUser, liveNow, problems };
