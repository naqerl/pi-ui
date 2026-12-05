# Connection health

The red connection strip is not an error log. It is the visible state of the
one event stream that feeds the chat, and it goes away by itself as soon as
that stream can deliver again.

## One owner, one stream

`useChat` owns the `EventSource` for the main conversation. The task and plan
chats do not open a second connection: their shims read the relayed frames and
the stream health published by the main chat on the same bus, so every surface
shows the same outage.

The supervisor keeps at most one live stream. When `EventSource` reaches
`CLOSED` — a 502, a non-SSE body or a redeploy does this — the old source is
closed and a fresh one is opened after 1 s, then 2 s, 4 s and so on, capped at
30 s. An `online` event or a tab becoming visible reopens at once instead of
waiting for the next backoff step. A source that is still `OPEN` but has
delivered no frame for 65 s is treated as dead and replaced. Every frame re-arms
that silence watchdog.

## The 2 s grace

An outage is real when the stream cannot deliver. It is not automatically news.
The first failure of an incident starts one 2 s timer; if a frame or an `open`
arrives first, the timer is cancelled and the strip never flashes during a
brief redeploy. The grace starts once per incident, not once per retry attempt.

After 2 s the strip is derived from the incident: an `open` or a `liveness`
frame clears it within one paint. There is no retry button and nothing to tap;
the supervisor is already doing the only useful work. Dismissal hides that
incident until the stream heals. Further failed attempts during the same
incident keep the id, so they do not bring the strip back. A later outage is a
new incident with a new id and shows again.

## What a reopen restores

`/api/stream` replays its frame set on every connection, and `onopen` refreshes
the snapshot. The existing queue, steer and draft revision guards keep rows
single and ordered, so a message sent while the stream was down is refilled
through the normal path rather than appended a second time.

## The server side

The browser strip is not the only symptom. The server records a
`ConnectionError` when its agent watch fails or its view cannot be handled. A
snapshot already cleared that error; now the next frame a live watch delivers,
and a successful reattach, clear it too. The clear is class-scoped: a
`ModelError` keeps its per-turn meaning and is not hidden by a healthy stream.

## The test seam

`POST /api/e2e/stream/fail {count}` exists only when `PI_E2E_DATA_DIR` is set.
It closes live streams and answers the next `count` `/api/stream` requests with
`503 text/plain`. It is a fault injector for the browser suite, not product API,
and the UI never calls it.
