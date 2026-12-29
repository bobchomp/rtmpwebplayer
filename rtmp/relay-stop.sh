#!/bin/sh
# Invoked by nginx-rtmp's exec_publish_done directive with the stream key as
# $1. Stops relay-start.sh's checking loop first (so it can't start anything
# new), then every relay it started for this stream.
set -u

STREAM_KEY="$1"
PIDDIR=/tmp/relay-pids

SUPERVISOR="${PIDDIR}/${STREAM_KEY}.supervisor"
if [ -e "$SUPERVISOR" ]; then
  kill "$(cat "$SUPERVISOR")" 2>/dev/null
  rm -f "$SUPERVISOR"
fi

# Each relay's loop, and its ffmpeg directly (see relay-start.sh).
for PIDFILE in "${PIDDIR}/${STREAM_KEY}-"*.pid; do
  [ -e "$PIDFILE" ] || continue
  kill "$(cat "$PIDFILE")" 2>/dev/null
  kill "$(cat "${PIDFILE%.pid}.child" 2>/dev/null)" 2>/dev/null
  rm -f "$PIDFILE" "${PIDFILE%.pid}.url" "${PIDFILE%.pid}.child"
done

# The audio player's stream (see relay-start.sh), so the next broadcast
# starts clean. A moment's wait lets its ffmpeg finish exiting first.
(sleep 2; rm -rf "/tmp/hls-audio/${STREAM_KEY}") &
