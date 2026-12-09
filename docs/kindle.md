# pi on the Kindle Scribe

`kindle/pi.koplugin` is a KOReader plugin that opens pi-ui as static, page-turnable
screens on an e-ink reader. It does not embed a browser: every screen is built from
the view models the server already resolves, so the plugin never re-implements a
server rule.

## Install

1. Jailbreak the Scribe and install KOReader.
2. Copy `kindle/pi.koplugin` into `koreader/plugins/` on the device.
3. In KOReader open **pi → Settings** and set the base URL. The default is
   `http://127.0.0.1:8787`; replace it with `http://<host>:8787`, where `<host>` is
   the machine running pi-ui.
4. Open **pi → Tasks**. The task list is the landing screen; no other client
   setting is written.

The plugin is Lua 5.1 only and has no third-party modules or C extensions. It uses
KOReader's own `socket.http`, `ssl.https`, `json`, `lfs` and BlitBuffer.

## What each screen fetches

One request per open. The only follow-up request is an explicit **Earlier** action.

| Screen    | Request                    |
| --------- | -------------------------- |
| Tasks     | `GET /api/state`           |
| Chat      | `GET /api/state`           |
| Task      | `GET /api/state`           |
| Plan chat | `GET /api/tasks/:id/chat`  |
| Stats     | `GET /api/dashboard`       |
| Dashboard | `GET /api/dashboard`       |
| Events    | `GET /api/state`           |
| Activity  | `GET /api/state`           |
| Diagram   | `GET /api/diagrams/:id`    |
| Earlier   | `GET /api/history?before=` |
| Image     | `GET /api/media/:id`       |

Writes use the same endpoints as the web client: `POST /api/message`,
`POST /api/steer/:id`, `POST /api/stop`, `POST /api/tasks`,
`PATCH /api/tasks/:id`, `POST /api/tasks/:id/chat` and
`POST /api/tasks/:id/questions/answer`. Every write is followed by one state
re-read; nothing is optimistic. A failed write keeps the previous content and adds
one error line, and is not retried automatically.

## The task ledger

The landing screen is the ledger. It opens on `tasks` when the plugin menu entry or
`Plugin:openClient()` is used, and `home` no longer exists. Each task is one row:
its status word, two spaces, and its title. The project is a group header, so it
appears once above its rows and never on a row. No id, timestamp, token or cost is
drawn in the list.

Open tasks are grouped by project, case-insensitively A–Z, with `no project` last
and tasks kept in ledger order inside a group. Every finished task goes into one
trailing `Done` group. A title longer than `wrap_width - 8` glyph columns is fitted
to that width in the model and ends in `…`; the full title stays on the row for the
tap notice.

The status words are pi-ui's: `Working`, `Blocked`, `Draft` (planning), `Proposed`,
`Backlog`, `Done` and `Open`. An open task with a live `blockedBy` dependency is
`Blocked`, and an open task with `lastWorkedAt` and no `releasedAt` is `Working`.
There is no stale marker and no failed or partial state. Subtasks are listed flat,
where the phone nests them; that is the one place the correspondence is not exact.

The list is read-only. It has no create, edit, approve, delete or status action, and
a row tap only shows `Not on the Scribe yet — <title>`. Those controls stay on the
web client until a detail screen exists.

## Repaint contract

- Opening a screen paints once with `UIManager:setDirty(widget, "full")`.
- Every later update is partial and covers only the lines that changed.
- A screen is repainted only when the digest of the fields it renders changes.
  Timestamps that the screen does not draw are not part of the digest, so a state
  poll that changes nothing calls `setDirty` zero times.
- There is no spinner, animation or sub-second timer. The only timer is the state
  poll: 15 seconds by default, armed while the main run is `running` or the open
  task's plan run is live, and cleared when the screen closes.
- A sparkline is painted when its series first appears and again only when its
  series digest changes. Reopening the same unchanged dashboard paints no plot.
- Removing a plot or shortening the plot band unions the previous chart band
  into the partial dirty region, so the old sparkline cannot stay on the screen
  as a ghost.
- Task rows are widgets: one fixed-width status `TextWidget` and one title
  `TextWidget` per row, inside a `HorizontalGroup`, all in a `VerticalGroup`
  inside a `ScrollableContainer`. The tree is rebuilt only when the row digest
  changes, never on scroll.
- A scroll that stays inside the current page paints `ui` over the list region;
  a scroll that crosses a page boundary paints `full`. One scroll issues exactly
  one dirty request.

## Request bounds

Every request is bounded by an eight second wall-clock deadline that covers
connect, headers, body and a stalled transfer. Before each socket call the wrapper
shrinks that socket's timeout to the remaining budget and, if the budget is gone,
closes the socket and raises instead of starting a call that would cross it. The
transport module's own `TIMEOUT` is never written. A crossed deadline returns
`{ ok = false, error = "timeout", deadline = true }`, so the tasks screen says
`can't reach pi at <host> — no answer within 8s` and drops the previous rows.
A refused connection is named immediately with `can't reach pi at <host>`.

A response that crosses the four MiB cap is refused before it can be held whole.
Closing the client closes its API instance, so a late request answers
`client closed` instead of reaching the network.

## Getting out

Every screen carries its own one-line header, `back · pi · <screen>`, above the
scrolling text. Tap the header band to go back; the hardware back key does the
same. Back on the task list closes the client and returns to the reader. The
action dialog always has a `Close` row, so an action can be dismissed without
choosing anything.

## When a frame freezes

A failed fetch, render, paint or tap handler closes the client and leaves the
reader usable instead of holding the screen. The last line of
`<KOReader data dir>/pi-plugin.log` names the screen that failed, for example
`pi abort screen=chat`. Each painted frame still appends one line of the form
`pi frame screen=<name> n=<frame> paint_ms=<int> payload_bytes=<int> at=<epoch>`.

The log also names the request that was in flight and the screen the reader was
on. When a write would cross 256 KiB the live file is renamed to `<path>.1`,
replacing an older `.1`, and a fresh live file continues with that line, so the
last two windows survive. If the rename fails the plugin keeps appending to the
live file rather than truncating it.

Every other line belongs to one of four families. Each is one line, uses epoch
seconds in `at`, and every request line carries the same per-client `id` from
start to finish:

- `pi req id=<rN> phase=start method=<method> path=<path> at=<epoch>`
- `pi req id=<rN> phase=beat method=<method> path=<path> elapsed_ms=<10000|20000|...> at=<epoch>`
- `pi req id=<rN> phase=done method=<method> path=<path> status=<code> elapsed_ms=<ms> at=<epoch>`
- `pi req id=<rN> phase=fail method=<method> path=<path> error=<kind> status=<code> elapsed_ms=<ms> at=<epoch>`
- `pi screen phase=enter screen=<name> reason=<open|back|action> at=<epoch>`
- `pi screen phase=leave screen=<name> reason=<open|back|action|close> at=<epoch>`

A path is cut at `?` before it is written, control and whitespace characters
become `_`, and a path longer than 120 characters ends in `...`. No header, body,
base URL or token is read by the logger. A failure line carries a kind such as
`timeout`, `connection_refused`, `http_500` or `response_too_large`, never a raw
transport error string.

A request that stays open longer than 10 seconds records a `phase=beat` line for
each 10 second boundary it crosses, with its `elapsed_ms` of 10000, 20000 and so
on. The beat is written at a socket boundary the request already reaches, so the
observer adds no socket call, changes no timeout and retries nothing.

Follow one `id` to see the whole request:

```
pi req id=r7 phase=start method=GET path=/api/state at=1700000000
pi req id=r7 phase=beat method=GET path=/api/state elapsed_ms=10000 at=1700000015
pi req id=r7 phase=fail method=GET path=/api/state error=timeout status=0 elapsed_ms=15000 at=1700000015
```

A `phase=start` with no `beat` and no `done` or `fail` for a request that should
have ended is the signature of a freeze that never returned: the device was not
idle, the request was still on the wire. A later non-blocking lane adds
`phase=cancel` and `lane=` to these same lines rather than a second request
vocabulary.

### Dashboard widget views

`GET /api/dashboard` carries each widget's resolved view under
`values[<id>].view`. The plugin renders that view and never repeats a server
mapping or builtin-source rule. A widget the server could not resolve carries
`values[<id>].error`, which becomes its own `error:` line. A payload that has no
resolved view for a widget also shows an `error:` line rather than a blank card,
so a payload gap is visible on the device.

## Charts

`chart.lua` turns a resolved `sparkline` view into a one-bit plot:

- the plot area is the panel width (`chart.PANEL_WIDTH`, 1860 on the Scribe) and
  the configured chart height;
- points map linearly between the series minimum and maximum;
- consecutive points are joined with one-pixel Bresenham rectangles;
- a flat series draws one horizontal line in the middle;
- a single point draws one centred pixel;
- there is no anti-aliasing, colour, gradient or fill.

Y tick labels are text (`chart.ticks`) and the plot itself is only `paintRect`
calls into a `BlitBuffer`, so the e-ink waveform does the refresh.

## Text

Headings, bold and italic text, lists, fenced code, tables and links reduce to
plain display lines. No `**`, backtick, `|` or heading `#` reaches the screen.
A task's 4-character id is the same short id the web client shows. The action
row lists every task id seen in the transcript; selecting one opens that task. All six resolved widget views (`stat`, `list`, `table`,
`status`, `markdown`, `sparkline`) use the same line renderer. A widget the
server could not resolve renders its own `error:` line and the other cards still
render, so a broken widget is never a blank card.

## Task body as a document

**Open as document** writes the rendered body to
`<KOReader data dir>/pi/task-<id>.txt` (a stable path per task) and hands it to
the reader. Page turns, search, highlights and the pen then work in KOReader's
normal document UI. The plugin never writes into a book's `.sdr/` directory.

## Settings

Only four `pi_`-prefixed keys are owned by the plugin in KOReader's settings:

| Key                | Default                 | Meaning                    |
| ------------------ | ----------------------- | -------------------------- |
| `pi_base_url`      | `http://127.0.0.1:8787` | pi-ui origin               |
| `pi_poll_interval` | `15`                    | state poll seconds         |
| `pi_font_size`     | `22`                    | display font size          |
| `pi_chart_height`  | `120`                   | sparkline height in pixels |

The plugin does not touch any other reader setting.

## Deliberately absent

Colour themes, the shader background, haptics, push notifications and the web
share target are browser-only surfaces. They have no e-ink equivalent here and
are not rendered.

## Tests

The pinned toolchain is installed once with:

```sh
node scripts/check-lua.mjs --install
```

It fetches luacheck 1.2.0, selene 0.28.0 and LuaLS 3.15.0 into
`~/.cache/pi-ui/lua-tools` (or `$ZEROSHOT_TOOLS/lua-tools` when that is set;
`PI_LUA_TOOLS` overrides both), checks each pinned sha256, and is idempotent. `lua5.1` and `luac5.1` come from the runner
image (`apt-get install -y lua5.1`). The gate never installs: a missing analyzer
fails `npm run lint` and names the install command above.

Four analyzer commands cover the tree, followed by the harness. Run them from
the repository root; LuaLS needs absolute paths or it silently ignores the
config:

```sh
find kindle -name '*.lua' -print0 | xargs -0 luac5.1 -p
luacheck kindle/pi.koplugin/*.lua kindle/test/*.lua
selene kindle/pi.koplugin/*.lua kindle/test/*.lua
lua-language-server --check="$PWD/kindle/pi.koplugin" --configpath="$PWD/kindle/lua-language-server.json" --checklevel=Error
lua5.1 kindle/test/harness.lua
```

`luac` parses every `.lua` under `kindle/`. Luacheck uses `.luacheckrc`
(`lua51`, 120 columns) and knows only `G_reader_settings` as a plugin global.
Selene uses the same single global through `selene.toml` and
`koreader-std.yml`. LuaLS checks the plugin sources at `Lua 5.1` with
`undefined-global`, `undefined-field`, `need-check-nil`, `param-type-mismatch`,
`cast-type-mismatch` and `redundant-parameter` as errors; the specs stay out of
its workspace because the harness stubs produce false `need-check-nil` hits.
`kindle/test/harness.lua` stubs `UIManager`, the widgets, `BlitBuffer`,
`socket.http`, `ssl.https`, `json` and `lfs`, and drives `render.lua`,
`chart.lua`, `api.lua`, `screens.lua`, `listview.lua` and `document.lua` against a scripted fake
pi-ui. The stub `json` decoder returns KOReader's null sentinel for a JSON null,
and the plugin normalises every decoded response at ingestion before any screen
reads it. The repaint assertions are explicit: zero `setDirty` for an unchanged
digest, one for a changed digest, and an empty timer table after close. The
frame-log cases assert one line per paint, its screen name and payload size;
the client cases assert that a raising render closes the client and that a
stalled transport paints `timeout` without closing it.

`node scripts/check-lua.mjs` runs all five commands and then the three fixtures
in `kindle/test/fixtures/`. The fixture outcome table is part of the gate:
`maybe_function` must pass luacheck and selene but fail LuaLS with
`undefined-field`; `undefined_global` (`UIManagr`) must fail all three; `clean`
must pass all three. An unexpected outcome names the fixture and exits non-zero,
so weakening a configuration flips an expectation and fails lint. The fixtures
are inputs, not analyzer scope.

CI runs the same script through `npm run lint` in the existing check job. On
GitHub Actions the script bootstraps the pinned toolchain when
`GITHUB_ACTIONS=true`; the local gate never installs and a missing analyzer
fails with the install hint. The workflow file carries no separate Lua install
step because the delivery app cannot update workflow files.

`scripts/check-no-comments.mjs` reads `--` comments out of `.lua` files under
`kindle/`, so `npm run lint` rejects a comment in the plugin as well.
