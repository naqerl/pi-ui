# MCP events

`@realmikekelly/pi-mcp-events` keeps its subscription list in memory. pi-ui
mirrors that list in `McpEventFeed`, which backs `mcpEvents` in `GET /api/state`
and the MCP widgets on the stats page. The feed reads the real cursor from
`event.data.cursor` first and falls back to `event.cursor`, because the hub sends
`"cursor": null` on the envelope and puts the position in the payload.

## Declarations and restart behaviour

Which event streams this process opens is configuration, not runtime state. It
lives in `${PI_CODING_AGENT_DIR:-~/.pi/agent}/subscriptions.json`, next to
`mcp.json`:

```json
{
  "version": 1,
  "subscriptions": [
    { "server": "zeroshot", "name": "hub", "arguments": {}, "title": "Zeroshot hub" },
    { "server": "tracer", "name": "alert", "arguments": { "severity": "critical" } }
  ]
}
```

The file is the single source of truth for membership, and **pi-ui writes it**.
A successful agent `mcp_events subscribe` appends a line; a successful
`mcp_events unsubscribe` or an Events-page `DELETE` removes it. Boot and
`reload` only read it. A line is a declaration, never state: it holds `server`,
`name`, `arguments` (default `{}`) and an optional `title`, and pi-ui never
writes a cursor, status, health flag or `enabled` into it. Deleting the line is
the off switch. Restore and watchdog re-opens use the extension's internal
`callTool()` path, so they cannot add, remove or duplicate a line.

Write operations are one serialized intent queue. Each operation re-reads the
file from disk, mutates only `subscriptions`, preserves `version` and any
unknown top-level keys, compares the serialized result and skips the write when
nothing changed. Writes use a temporary file in the same directory and rename
it into place. A file that does not parse is **never overwritten**;
reconciliation aborts, live streams are kept, and the error is surfaced in
`/api/state` and on the Events page. A failed write is logged once and shown as
`subscriptionConfig.writeError` while the live stream keeps working. The agent
directory is assumed to have exactly one pi-ui owner; a second writer would
last-write-win rather than lock.

**With no file, no streams are restored.** A fresh data dir or a new container
starts with no event streams until the agent subscribes or the operator writes
a line; the boot log says
`mcp: no subscriptions.json; no event streams declared`. A missing file has no
declarations, so it also prunes the whole cursor cache; nothing is restored
until a line is written. A present file, even
`{"version":1,"subscriptions":[]}`, is the whole list. An unknown `version` is
an error, not an empty list. There is no seeding and no separate ownership
guard.

`DATA_DIR/mcp-subscriptions.json` is now a **cache keyed by `stableId`**, not
the membership list. It keeps the adapter `id`, the server `generation`,
`cursor`, `status`/`state`, the last 1,000 `deliveredEventIds`, health fields
and `updatedAt` for declared streams only. The `stableId` is derived from the
server, stream name and sorted arguments, so it survives a restart and does
not depend on argument order: the common no-arguments form is `zeroshot/hub`,
and arguments add a short canonical digest. The adapter `id` still changes
when the process subscribes again. Reconciliation prunes cache rows whose
stable id is not declared, so the data dir holds exactly the cursors of the
declared streams.

The hub cursor is a per-daemon counter, so a hub restart starts at `hub:1`
again. A subscribe therefore captures a `generation`: the hub's
`GET /v1/hub/daemon` `startedAt` and `pid` when it states one, otherwise the
adapter's session identity. Event keys and outbox dedupe keys include that
generation, so `hub:1000` from the new daemon is not the `hub:1000` already
delivered by the old one. The runtime refreshes the generation whenever the
adapter opens a replacement protocol connection, before that connection can
emit a renumbered event, as well as on subscribe/list/restore. A changed
generation drops that `stableId`'s seen ids and waiting outbox entries before
the new stream is accepted; other subscriptions keep theirs. Delivery items
carry the generation too, so an outbox merge cannot fold a new epoch into an
old pending text with the same cursor. Servers that state no generation, and
rows written before this field existed, keep the original two-part key.

A 1.6.7 registry has none of the new fields. Loading it derives the stable id,
sets the adapter id to null, derives `enabled` from the status, and writes the
upgraded document once. Writes go to a temporary file in the same directory and
are renamed into place, at most once per second; shutdown forces a final flush.
A missing cache file, a corrupt cache file or an unknown registry version is
logged once and treated as an empty cache, never as a boot failure.

Once the MCP adapter is ready, and before the first turn, every declaration is
subscribed again through the extension's own subscribe path. Its cursor comes
from the cache by `stableId`, or `null` when the declaration is new. A new
declaration skips the probe entirely: there is no stored position, so there is
no history to call a gap. For a cached cursor, pi-ui asks the server whether it
still belongs to a live subscription with an `events/poll` probe; a server that
does not implement the probe is checked through `events/list`. A `NotFound`
(`-32023`) or unknown stream records `lastError` on the declaration's cache row,
logs `mcp: dropped restored subscription …`, and reports the declaration as an
error row. The declaration stays in `subscriptions.json` and the supervisor
keeps retrying it on the one ladder; a missing cache row or a quarantined
`cancelled` row never excuses a declared stream from boot reconciliation. If the cursor probe would replay a backlog whose first event
predates this process by more than a 15-minute grace window, the restore
subscribes with `cursor: null` and records one gap (`from`, `missedSince` from
`lastEventAt`, and `at`) instead of replaying it. The gap reaches chat as a
single “N events were missed while pi was not running” status chip. A recent
backlog — the ordinary “pi restarted a moment ago” case — still replays from
its stored cursor. The paged-catalog fallback also keeps its recovered cursor,
because that is a position rather than a backlog.

The same grace is applied per event to every batch that arrives on a stream,
not only to what the cursor probe predicts. An adapter that reconnects can hand
over its own buffered backlog; an event older than the grace is counted as
dropped, kept out of the queue and never delivered, while a fresh sibling in
the same batch is delivered normally. The “N older events dropped from this
batch” line and the debug log keep the drop visible. An event without a usable
timestamp cannot be judged, so it is delivered as before and logged.

Each successful restore logs one line,
`mcp: restored subscription <server>/<name> at <cursor>`. If a server is
unavailable, its entry stays in the registry and is retried when that server
answers again.

A restart therefore starts from the last cursor instead of `null` ("start from
now" for a fresh subscription). If the hub still re-delivers part of its
retained window, the feed first checks the persisted event ids for the stable
id. An id already delivered before this process started is stored with
`replayed: true`, does not change the chat notice, and is not submitted to the
model. The feed also records the process boot time once and treats any event
whose timestamp predates it as replay even when the adapter reports
`replayed: false`, which covers a cursor the server no longer honours.

For an upgraded or cursor-only entry the feed also treats an event at or
below the restored subscription's `hub:<n>` high-water mark as a replay.
`hub:snapshot:a:b` and other cursors are opaque: they are stored, never
compared. A duplicate of an event first delivered live is dropped after that
one live delivery. A replay-only flush is not an extension message, so no turn
is started. A mixed flush keeps the new events and reports
`replayed N event(s) from <server>, skipped`.

`GET /api/state` carries both identities in `mcpEvents.subscriptions[]`: `id`
(the current adapter id) and `stableId`. The feed keeps one visible row per
stable id, but remembers every adapter id that ever represented it. The events
page and the MCP widgets use a title when one exists; a stream with arguments
falls back to its stable id, while a no-argument stream shows its name.
`DELETE /api/mcp/subscriptions/<stableId>` stops every live adapter
stream for that identity, marks the cache entry `cancelled` with
`enabled: false`, removes its line from `subscriptions.json`, and is
idempotent; its response carries `declaredAfter: false`. A late status notice
for the cancelled adapter id cannot turn the entry back on; a genuinely new
subscribe gets a new adapter id and appends a new line. Streams stopped by
reconciliation because their server disappeared, or dropped as `NotFound`, pass
`removeDeclaration: false`, so a forgotten declaration stays in the file and is
retried later instead of being silently erased.

`reload target=mcp` re-reads `mcp.json` and `subscriptions.json`;
`reload target=subscriptions` re-reads only the declarations. After either
read, pi-ui stops live streams whose line is gone, prunes their cache rows and
opens newly declared streams. Its result carries a `subscriptions` block with
`declared`, `opened`, `stopped`, `pending`, `errors` and `stoppedIds`; the last
one lets the event feed cancel rows for streams whose line disappeared.
`/api/state` exposes
`mcp.subscriptionConfig` (`path`, `present`, `error`/`writeError`, and entries
marked `live`, `pending` or `missing-server`), and the Events page shows one
`Declared in subscriptions.json: N (X live, Y waiting)` line plus a warning
row for every pending or missing-server declaration.

## Stream health

Cursors are opaque. Every ingest path stores the cursor the server returned,
even when it moves backwards, when `truncated` is true, or when the result has
no events; event ids, not cursor numbers, decide whether a frame was already
delivered. Each row also carries `lastEventAt` (the last pushed event),
`lastHeartbeatAt` (the keepalive that proves the push stream itself is alive),
`lastPollAt`, `lastError` and `lastErrorAt`. A poll only proves the cursor and
never counts as stream traffic or overwrites `lastEventAt`.

The watchdog checks every 15 seconds. A push stream that delivers no event and
no heartbeat for 60 seconds (three heartbeat intervals) is marked `stalled`
and reopened from its persisted cursor. The row reads `recovering` while that
unsubscribe + subscribe runs. A successful re-open stays `active`, but its
recovery is not confirmed until the first heartbeat or pushed event; without
one the next silence window counts as a failed recovery. Two failed recoveries
mark it `dead` and leave the reason visible; the supervisor still reports and
retries a declared stream rather than stopping. `state` is one of `active`,
`stalled`, `recovering`, `dead` or `cancelled` on every subscription. The MCP
status card and the events page paint `stalled` and `dead` rows in the warning
colour and show `lastError` or `lastReconnectReason`, so a quiet stream cannot
look healthy.

A declared stream is always either live or visibly failed. Both `mcp_events
{action:"list"}` and `/api/state` build `mcpEvents.subscriptions[]` from the same
projection: exactly one row per declaration, carrying `stableId`, `server`,
`name`, `arguments`, and either the adapter's live row or a synthetic row with
`status` (`error` or `dead`), `lastError`, `lastErrorAt`, `nextRetryAt` and
`attempts`. A declaration whose server is missing from `mcp.json` reports
`lastError: "server not configured"`. Deleting the declaration removes its row;
the off switch stays an off switch. A failed restore, a refused subscribe or a
terminal stream writes those fields into the stream's own cache record before
the next retry, so a restart still reports the last failure and when it was
seen. Reopens use one ladder, 5/10/20/40/60 s and then a steady 60 s until the
stream is live; `dead` is a report, not a reason to stop trying. The cache stays
version 1 and the new fields are additive; the declaration file's schema does
not change.

For a test or a small deployment the defaults can be shortened with
`PI_MCP_WATCHDOG_INTERVAL_MS`, `PI_MCP_HEARTBEAT_INTERVAL_MS` (the stall limit
becomes three of these unless overridden) and `PI_MCP_STALL_MS`. A successful
protocol connection also clears every stale boot failure for that server, so
availability is recomputed from the latest observation rather than a
write-once list.

### A blip is not news

A subscription's status is display state, not a chat turn. The first unhealthy
frame for a durable `stableId` (`reconnecting`, `opening` on a dead row,
`failed`, `ended` or `stalled`) draws one chat chip and starts a quiet clock.
More frames update that same chip without restarting the clock. If an `active`
frame arrives inside the window the chip reads recovered and no model turn
starts; a quick loss and return is therefore one chip and no prompt. The client
SSE connection chip and the `ConnectionError` run-error header keep their own,
separate rules.

When the window expires without a live, fresh `active` the outage becomes news
once: the stored status text is delivered to the model through the normal MCP
notice path, and the recovery after it speaks exactly as it did before. The
window is the supervisor's own retry ladder — 5, 10, 20, 40 and 60 seconds,
135 s in total — plus one 30 s supervise interval on each side, 195 s by
default. Shorter than the ladder and the model hears about an outage the
runtime is still healing. A frame whose `state` is `stalled` is an exhausted
ladder rather than a retry, so it speaks immediately even inside the window;
the chat timer afterwards is idempotent, so the episode still speaks only once.
The clock is keyed by `stableId`, never the adapter `id`, because the extension
mints a new adapter id per connection.

`PI_UI_MCP_OUTAGE_NOTIFY_MS` stays an absolute override for a test or a small
deployment, in the same style as `PI_UI_QUIET_AFTER_MS`. It is deliberately
separate from `MCP_STREAM_HEARTBEAT_TIMEOUT_MS` (65 s): one decides whether
delivery is still fresh, the other decides when the model should hear about an
outage. The default arithmetic reads the built-in ladder; a deployment that
shortens the ladder with `PI_UI_MCP_SUPERVISE_RETRY_MS` must set
`PI_UI_MCP_OUTAGE_NOTIFY_MS` to its shortened budget plus the same two 30 s
intervals, or the window will outlive the ladder it is waiting on. Chip-only
statuses never enter `DATA_DIR/mcp-outbox.json`, so a restart cannot replay an
old blip into the prompt.

When no tracked subscription owns a status notice, the model-delivery list is
closed and content-first: a restore gap (`mcp-events-gap`,
`details.kind === "restore-gap"`, or the "events were missed while pi was not
running" phrasing), a truncation warning, the `mcp-events` envelope, and any
notice without the status head still reach the model; `mcp-ui-status`,
`mcp-events-status`, unattributed text behind the head, and the runtime's own
`mcp-recovery` prose do not. `mcp-recovery` is never dropped by the
supersession check: a self-healed reconnect that still made the runtime
re-initialise the session folds into one `mcp/status#unattributed:<server>`
chip.

### Reliable event delivery

Event IDs, not `replayed` provenance, determine novelty. Age is a separate
gate: an event older than the restore grace is not news, however unfamiliar its
id. The durable delivered set means one thing only: a notice for that id was
submitted and its chip was committed. Merely seeing an id — a duplicate push, adapter
status metadata or a replay entry — never enters that set. `replayed: true` is a
display fact, not a delivery decision, so a replayed entry that never produced a
chip is offered again on the next drain with its original timestamp and cursor.

Before a push batch advances its stored cursor, its exact novel subset is
atomically saved in `DATA_DIR/mcp-outbox.json`. Pending batches retry FIFO and
survive restart. Each delivery uses the same durable `requestId` on every
attempt, including a crash after submission but before removing the pending
record. A failed submission therefore leaves the id novel and the chip pending;
the successful retry commits it exactly once. The outbox keeps the newest 500
accepted event identities per `stableId` (trimmed and persisted on every
write); the subscription registry also retains its per-stream delivered-ID
window. Providers must supply stable event IDs. Retention is bounded, not an
infinite replay ledger.

Startup recovery resumes from the stored push cursor when that backlog is
recent; an old backlog starts from now and reports one gap instead. Poll
probes, heartbeats, and status frames do not acknowledge events. A provider
that can no longer replay a cursor reports `truncated` through the installed
event adapter; its “replay is truncated … some events are unavailable” warning
now reaches a persistent chat status chip instead of a no-op UI notification.
A restored stream stays capped for its first 15 minutes: a replayed burst
produces at most one merged event chip per batch, plus one gap chip for events
beyond `MAX_PENDING_MCP_EVENTS`, so a continuous replay cannot outrun the
outbox merger. Unknown streams remain failures; no undocumented cursor reset is
guessed.

Live delivery uses bounded idle batches and per-event busy deliveries with the existing queued-burst merger,
not the old in-memory ten-minute coalescer. This keeps retry/restart identity
stable without persisting mutable coalescer state. Filesystem persistence errors
retry FIFO and prevent later batches from overtaking the unacknowledged push cursor. Keep the data directory on
persistent storage along with the conversation database.

## Plan review (scribe)

A review service such as `naqerl/scribe-review` is one ordinary server entry in
`mcp.json`; nothing in pi-ui imports it. The plan session is the only session
that gets it, together with `mcp_events`:

```json
{
  "mcpServers": {
    "scribe": {
      "url": "https://scribe.naqerl.com/mcp",
      "headers": { "Authorization": "Bearer ${SCRIBE_MCP_TOKEN}" },
      "description": "Plan review: review_submit returns the topic_id, review_get reads it, review_replace revises it, and review.annotation reports annotated PDFs for that topic."
    }
  }
}
```

The `topic_id` is not configured here: `review_submit` returns it, the planner
records it in the task body (`topic_id=<id>`) so a later session can continue the
same topic, and every subscription and replace call uses that value.

The plan prompt submits the finished plan with `review_submit`, records the
returned `topic_id` in the task body, declares
`{ "server": "scribe", "name": "review.annotation", "arguments": { "topic_id": "…" } }`
through `mcp_events` so the declaration lives in `subscriptions.json`, and acts
on the annotated PDF according to the annotation's `intent`. Other MCP servers'
tools stay out of the plan session.

A `review.annotation` event is routed to the plan session of the task whose body
contains `topic_id=<id>`; the topic comes from `data.topic_id`, else the
`/topics/<id>/` segment of `data.pdf_url`. The route is chosen when the outbox
delivers the item, so cursor ownership and seen-key dedupe stay with the outbox.
With no claiming task, or when that task has no live plan session, the item is
delivered to the main chat exactly as before. The plan conversation receives it
as one `ui.mcp-notice` chip labelled `Plan review`, never a user bubble.

### Fold the notes into the plan

`revise` (also the default when `intent` is absent) reads the ink, rewrites the
seven-section body with `edit_task`, and submits the next revision of the same
topic with `review_replace`. Chat gets one line per note: what it said and which
section changed, or that it could not be read together with its `crop_url`.
Each annotation is resolved once with `{ "kind": "revision", "revision": n }`.

### Turn the notes into a task

`implement` changes no plan revision. It calls `propose_task` once, with every
implementable note quoted verbatim as one acceptance criterion under
`## Requirements`:

```text
From annotation <id> page <n> (<heading>): <what the note asks>
```

The draft names its source topic and revision, and those criteria must survive
the draft's own planning. The operator is told the draft id and the annotation
is resolved with `{ "kind": "task", "task_id": "…" }`. `approve` rewrites
nothing and is never resolved: it is reported in chat with its revision and
annotation id, and the task's approval state stays with the operator. A note
that is a question, joke or aside is quoted as not treated as an instruction; an
unreadable note is reported with its page heading and `crop_url` without
blocking the others.
