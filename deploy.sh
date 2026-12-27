#!/usr/bin/env bash
# Wraps `docker compose up -d --build` with a live-stream safety check.
#
# db.json lives inside the dev-backend container's own Docker volume, not
# on the host filesystem, so live status is read via `docker compose exec`
# rather than reading a file directly - this also means a container that
# isn't running yet (e.g. the very first deploy) just fails the check
# harmlessly, since nothing could be live through it anyway.
#
# Always asks for confirmation before deploying - a plain "Would you like to
# deploy?" if nothing's live, or a more pointed "Deploy anyway?" warning if
# something is. A bare (no services named) run also asks separately whether
# to rebuild the RTMP ingest server - see below.
#
# This is the dev deployment only - see README's "Dev/staging deployment"
# for the separate production folder, with its own deploy.sh. There's no
# "don't silently restart a deliberately-stopped dev" concern here the way
# there was when dev shared a compose file with production: this folder's
# only services ARE dev, so choosing to deploy it already means choosing to
# have it running.
#
# Usage:
#   ./deploy.sh              # rebuild everything - asks first whether to include RTMP
#   ./deploy.sh dev-backend  # rebuild specific service(s) only - no RTMP prompt, already scoped
#   ./deploy.sh --force      # skip every prompt entirely, full rebuild as before
set -euo pipefail
cd "$(dirname "$0")"

FORCE=false
ARGS=()
for arg in "$@"; do
  if [ "$arg" = "--force" ]; then
    FORCE=true
  else
    ARGS+=("$arg")
  fi
done

# Rebuilding dev-rtmp restarts the container actually holding the live RTMP
# connection - that drops any live stream outright, along with its relays
# to YouTube, Facebook and other outputs. Only asked on a bare "rebuild everything" run
# with no services named - naming specific services, or --force, means
# you've already made that call.
REBUILD_RTMP=true
if [ "$FORCE" = false ] && [ ${#ARGS[@]} -eq 0 ]; then
  read -r -p "Rebuild the RTMP ingest server too? This drops any live stream. [y/N] " RTMP_REPLY
  case "$RTMP_REPLY" in
    y|Y|yes|YES) ;;
    *) REBUILD_RTMP=false ;;
  esac
fi

# Whether this run touches dev-rtmp at all - the above answer for a bare
# run, or a direct check of what was actually named otherwise.
if [ ${#ARGS[@]} -gt 0 ]; then
  REBUILD_RTMP=false
  for s in "${ARGS[@]}"; do
    [ "$s" = "dev-rtmp" ] && REBUILD_RTMP=true
  done
elif [ "$REBUILD_RTMP" = false ]; then
  ARGS=(dev-backend)
fi

# Prints "<channel name>|<minutes live>" for each currently-live channel, or
# nothing if none are live (or the container isn't running / db.json can't
# be read - fails open rather than blocking a deploy over an unrelated
# problem). Runs node *inside* the container via `exec` rather than on the
# host - a bare Docker host (like DigitalOcean's 1-Click Docker droplet) has
# no Node.js installed at all; it only exists inside the app's own containers.
check_live() {
  docker compose exec -T dev-backend node -e '
    try {
      const fs = require("fs");
      const db = JSON.parse(fs.readFileSync("/app/data/db.json", "utf8"));
      Object.values(db.channels || {})
        .filter((c) => c.isLive)
        .forEach((c) => {
          const mins = c.lastLiveAt
            ? Math.round((Date.now() - new Date(c.lastLiveAt).getTime()) / 60000)
            : null;
          console.log(c.name + "|" + (mins === null ? "?" : mins));
        });
    } catch (e) {
      // Malformed/unreadable db.json - treat as "nothing live" rather than blocking.
    }
  ' 2>/dev/null || true
}

if [ "$FORCE" = false ]; then
  LIVE="$(check_live)"
  if [ -n "$LIVE" ]; then
    echo "Currently LIVE:"
    while IFS='|' read -r name mins; do
      echo "  - $name (live ~${mins} min)"
    done <<< "$LIVE"
    echo
    if [ "$REBUILD_RTMP" = true ]; then
      echo "Rebuilding now will drop the RTMP connection and cut the stream(s) above."
    else
      echo "RTMP itself isn't being rebuilt, so the stream(s) above should keep running."
    fi
    read -r -p "Deploy anyway? [y/N] " REPLY
  else
    read -r -p "Would you like to deploy? [y/N] " REPLY
  fi
  case "$REPLY" in
    y|Y|yes|YES) ;;
    *) echo "Aborted - nothing was deployed."; exit 1 ;;
  esac
fi

# Compose otherwise also rebuilds and restarts whatever the named services
# depend on (dev-backend depends on dev-rtmp), which would drop a live stream
# even on a backend-only deploy whenever the dev-rtmp image has changed.
DEPS_FLAG=()
[ "$REBUILD_RTMP" = false ] && DEPS_FLAG=(--no-deps)

# What's being deployed, for the admin panel's Server tab (health.js).
if git rev-parse --git-dir >/dev/null 2>&1; then
  printf '{"commit":"%s","subject":"%s","date":"%s","branch":"%s","deployedAt":"%s"}\n' \
    "$(git rev-parse --short HEAD)" \
    "$(git log -1 --format=%s | sed 's/[\\"]/ /g' | cut -c1-120)" \
    "$(git log -1 --format=%cI)" \
    "$(git rev-parse --abbrev-ref HEAD)" \
    "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > backend/src/version.json
fi

echo "Deploying..."
docker compose up -d --build "${DEPS_FLAG[@]}" "${ARGS[@]}"
