---
name: goal-watcher
description: Pings Claude Code sessions whose /goal is stuck waiting on a PR. Reads the local sessions dashboard (http://127.0.0.1:4317), and for each session the dashboard marks as ready, sends it the prepared message with SendMessage. Use when the user says "run the goal watcher", "ping my goal sessions", or runs it on a loop (/loop 2m /goal-watcher).
---

# Goal watcher

The dashboard server (`server.js` in the claude-crew repo) already did the thinking. Every minute it
reads each live session's active goal and its PRs from GitHub, and decides "wait" or "ping", and writes
the message. Your job is only to deliver the pings and report them back. Do not look at PRs yourself,
do not change code, and do not message sessions the server did not mark as pending.

## Steps

1. Get the pending pings:
   ```bash
   curl -s --max-time 10 'http://127.0.0.1:4317/api/watch?pending=1'
   ```
   If the call fails, say "Dashboard server is not running. Start it with: node server.js (in the claude-crew folder)"
   and stop. If `items` is empty, say "No sessions need a ping." plus one short line per session from
   `curl -s 'http://127.0.0.1:4317/api/watch'` (name: reason), and stop.

2. For each item in `items`:
   - Send `item.message` exactly as given, with the SendMessage tool, to `item.sessionName`.
     (If SendMessage is not loaded yet, load it with ToolSearch `select:SendMessage`.)
     If the name is ambiguous or not found, run ListAgents, pick the row whose name matches
     `item.sessionName`, and send again using the name with its ` [ref]`.
     Never send to your own session.
   - Only after the send succeeded, record it so the session is not pinged again for the same state:
     ```bash
     curl -s -X POST 'http://127.0.0.1:4317/api/watch/sent' \
       -H 'content-type: application/json' \
       -d '{"sessionId":"<item.sessionId>","key":"<item.key>"}'
     ```
     A 409 reply means the state changed since you read it. Skip it; the next run picks up the new state.

3. Reply with one line per session you pinged: session name, PR numbers, and `item.kind`
   (`work` = it has failed checks or unresolved threads to fix, `ready` = everything passed and it should
   end its turn so the goal check runs, `closed` = its PR is merged or closed). Nothing else.
