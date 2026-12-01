# Dashboard

The page left of the chat (`?page=stats`) is a dashboard the agent can edit. It
starts from the committed default board, and the agent adds, moves and removes
widgets with five tools. See [dashboard-widgets.md](dashboard-widgets.md) for
the source registry, discovery endpoint, tombstones and reset. The chat
header shows no MCP status; these two widgets replace it. Widgets only show
data: the page never renders HTML or JS from a widget. Opening a bot from the
bots list is the one row action; it opens that bot's chat, not a second widget
renderer. The bot chat reuses the shared transcript and composer; because
`/api/bots/:id/chat` has no stop or steer route, it hides those controls rather
than showing buttons that cannot work. See [bots.md](bots.md) for what a bot is,
its workspace and the browser server's tools.

## Files

- `DATA_DIR/dashboard.json`: widgets, layout and `tombstones`. It holds
  scripts, never tokens. Missing or invalid JSON falls back to
  `DEFAULT_DASHBOARD`. Deleted ids are tombstoned so seeding does not recreate
  them. `defaultVersion` is recorded when the file predates the committed
  default, so the page can offer a reset.
- `DATA_DIR/dashboard-state.json`: the last value, error and history of each
  poll and static widget, so the page shows something right after a restart.

`GET /api/dashboard` returns widgets (poll scripts stripped), layout, values,
the builtin `jobs` and `session` data, `polling`, and `defaultVersion` when a
newer default is available. `GET /api/dashboard/sources` describes every
registered source with a live sample. `POST /api/dashboard/reset` restores
`DEFAULT_DASHBOARD` and clears tombstones. Changes go to every open client as a
`dashboard` event on the stream. `DELETE /api/dashboard/widgets/:id` is what the
card menu calls.

## Tools

| Tool               | Arguments                                                        | Does                                                                                                                                                                                                                                                                             |
| ------------------ | ---------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `dashboard_get`    | none                                                             | Sections, widget configs, last values, errors and whether polling is on.                                                                                                                                                                                                         |
| `dashboard_upsert` | `id`, `replace?`, `title`, `kind`, `source`, `mapping`, `chart?` | Adds or replaces a widget, runs it once and returns `{view, error, sample, logs, notes, polling}` so the agent can fix the mapping or script and try again. `replace:true` deliberately changes the source under an existing builtin id. `chart` is sparkline presentation only. |
| `dashboard_remove` | `id`                                                             | Removes a widget and its slot.                                                                                                                                                                                                                                                   |
| `dashboard_push`   | `id`, `data`                                                     | Sends data to a `static` widget and renders it.                                                                                                                                                                                                                                  |
| `dashboard_layout` | `sections: [{title?, widgets: [{id, span?}]}]`                   | Orders widgets into titled sections. `span` is `full`, `half` or `third` on wide screens; phones show one column. Widgets left out go to a final section.                                                                                                                        |

There is no refresh tool: poll widgets refresh on their own while someone looks
at the page.

## Sources

- `{"type": "builtin", "name": …}`: live pi-ui data from the source registry
  (see [dashboard-widgets.md](dashboard-widgets.md) and
  `GET /api/dashboard/sources`).
  - `context`: `tokens`, `window`, `percent`, `text`
  - `tokens`: `input`, `output`, `cacheRead`, `cacheWrite`, `totalTokens`, `cost`, `costText`, `rows[]` (`key`, `label`, `value`)
  - `cache`: `read`, `write`, `hitRate`, `hitPercent`, `text`
  - `mcp`: `count`, `unavailable`, `servers[]` (`key`, `name`, `available`, `authRejected`, `tools`, `subscriptions` (live subscription titles, or their stable ids when no title exists), `state`, `detail`). An available server's `detail` is its tool count (`no tools`, `1 tool`, `4 tools`); other rows are `auth rejected` or `unavailable · <reason>`. A live subscription is appended as ` · subscribed: <titles or stable ids>`.
  - `mcp_events`: `total`, `live` (servers with a live subscription), `latest`, `events[]` (the last 3, newest first: `key`, `id`, `server`, `name`, `timestamp`, `time`, `summary`, `label`, `value`, and `replayed: true` only when it is a replay), `subscriptions[]` (`key`, `id`, `stableId`, `server`, `name`, `title`, `status`, `label`, `state`, `detail`; the label is the title, or `stableId` when the title is absent)
  - `jobs`: `total`, `running`, `jobs[]` (`id`, `name`, `status`, `exitCode`, `label`, `state`, `detail`, …)
  - `session`: `conversationId`, `model`, `run`, `rows[]`
  - `task_reopens`: reopen totals and `rows[]` grouped by project
  - `task_durations`: closed-task `count`, `avgMinutes`, `p50Minutes`, `p90Minutes`, `longestMinutes`, `projects[]`
  - `bots`: `total`, `working`, and `bots[]` (`id`, `name`, `lastMessage`, `working`, plus the list-ready `label` and `value`)
- `{"type": "poll", "script": "…", "intervalSec": 60, "timeoutSec": 10}`: the
  script is the body of an async function that gets `fetch`, `env`, `prev` (the
  last result) and `log(...)`, and returns JSON.
- `{"type": "static"}`: data the agent sends with `dashboard_push`.

### How polls run

- Each run is a fresh worker thread with only `fetch`, `env`, `prev` and
  `log`. It cannot reach the server's state, and a busy loop is cut off at the
  timeout without stalling the server.
- `intervalSec` is at least 30 (default 60). `timeoutSec` is 1 to 30 (default
  10). A result over 128 KB is an error, so return only what the widget shows.
  At most 10 poll widgets.
- Polls run only while some client has the page open and visible. The page
  reports itself every 20 s and when it is hidden or closed; a client that goes
  silent counts as gone after 45 s.
- A failed run keeps the last good value and shows a `stale` badge (`error`
  if there was never a good value). After 5 failures in a row the interval
  doubles each time, up to an hour, and the agent gets one queued message with
  the error. One success resets this.
- `env` is the server's environment. Put tokens there and read them from
  `env`; never write them into a script. Strings that look like tokens
  (`Bearer …` and other auth headers, `ghp_…`, `sk-…`, `xoxb-…` and similar
  prefixes, JWTs, long mixed-case runs, and the value of any env var whose name
  has `TOKEN`, `SECRET`, `PASSW`, `API_KEY`, `AUTH` and the like) are masked as
  `••••` before a value is stored or shown, including in `prev` and `log`
  lines. Plain hex such as hashes and ids is left alone.

## Kinds and mapping

Mapping values are paths into the source data: `a.b`, `servers[].name` (one
value per element), `items[0]`, `items[-1]`, `list.length`, `$` for the whole
value. A value starting with `=` is a literal: `"label": "=servers"`. A path
that matches nothing is an error, with a sample of the data, so a typo shows up
in `dashboard_upsert`.

| Kind        | Fields (* required)                                                                                                                                                                                                                                 |
| ----------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `stat`      | `value`*, `label`, `delta` (number or `+3`, draws a trend arrow), `unit`, `progress` (0 to 100 meter)                                                                                                                                               |
| `list`      | `items`* (array), `key`, `label`, `value` (relative to each item), `empty`                                                                                                                                                                          |
| `table`     | `columns`* (`{"Header": "path"}`), `rows` (array; column paths are then relative to each row), `empty`                                                                                                                                              |
| `sparkline` | `value` (a number; its history is drawn) or `series` (a number array, an object of named number arrays where `null` is a gap, or `[{key, label?, points: (number \| null)[]}]`), `labels` (optional x tick labels), `label`; optional `chart` below |
| `markdown`  | `text`* (raw HTML shows as text)                                                                                                                                                                                                                    |
| `status`    | `items` with `label`, `state`, `detail`, `key`; or one `state`* and `label`. `ok`/`running`/`up` are green, `warn`/`off`/`starting` amber, anything else red.                                                                                       |

A sparkline also takes an optional data-only `chart` block. The original
five-key shape (`type`, `color`, `height`, `yDomain`, `showTooltip`) still works
and becomes a one-series chart with the same rendering as before:

```json
{
  "type": "bar",
  "color": "var(--chart-2)",
  "height": 40,
  "yDomain": [0, 100],
  "showTooltip": true
}
```

The general shape is:

```json
{
  "type": "area",
  "color": "var(--chart-1)",
  "height": 120,
  "legend": true,
  "showTooltip": true,
  "yDomain": [0, 250],
  "y": { "format": "currency", "ticks": 4, "currency": "€" },
  "x": { "labels": ["Mon", "Tue", "Wed", "Thu"] },
  "series": [
    {
      "key": "actual",
      "label": "Actual",
      "color": "var(--chart-1)",
      "type": "line",
      "dashed": false
    }
  ],
  "reference": [{ "value": 200, "label": "Budget", "color": "var(--chart-4)", "dashed": true }]
}
```

- `type` is `area` (default), `line` or `bar` and is the default for every
  series. `color` is the legacy single-series colour; `series[i].color` wins.
  Colours default to `var(--chart-1)` … `var(--chart-6)` cycling by series
  index. Widget colours must be `var(--token)` references or
  `color-mix(in srgb, …)` expressions built from them; literal colours are
  rejected so every plot follows the active theme.
- `height` is 12–400 px (default 40). `legend` defaults to true when there is
  more than one series. `yDomain` is `"auto"`, a fixed `[min, max]`, or omitted.
- `y.format` is `number`, `currency` (whole units, default symbol `€`),
  `percent` (`NN%`) or `bytes` (`1.2 MB`); `y.ticks` (0–10) shows the y axis
  with that many formatted ticks. Without `y.ticks` the y axis stays hidden.
- `x.labels` are tick labels aligned with the points; without them the x axis
  stays hidden. Labels beyond the longest series are dropped, and a shorter
  series simply has a gap there.
- `series` has 1–6 entries. `key` indexes the mapped series data, `label`
  defaults to the key, `dashed` draws a dashed line, `fillOpacity` (0–1,
  default 0.35) applies to areas, and equal `stack` ids stack together.
- `reference` has 0–4 horizontal lines. Each is drawn at `y={value}`, defaults
  to `var(--chart-4)` and dashed.
- Unknown keys are rejected. The chart block only changes how the mapped
  numbers are drawn; it cannot supply HTML, scripts or expressions.

### Series data shapes

The sparkline mapping reads any of these:

```json
{ "series": [12, 18, 14, 25] }
```

```json
{ "series": { "actual": [12, 18, 14], "projection": [16, 22, 27] } }
```

```json
{
  "series": [
    { "key": "actual", "label": "Actual", "points": [12, 18, null, 25] },
    { "key": "projection", "points": [16, 22, 27, 30] }
  ],
  "labels": ["Mon", "Tue", "Wed", "Thu"]
}
```

`null` draws a gap, in both the declared points array and the object of named
arrays. A series given as an object of named arrays accepts `null` for a gap,
so a projection can be padded with `null` up to today instead of shortened.
Use mapping `{ "series": "series", "labels": "labels" }`
to pass the named shapes through; the legacy `{ "series": "values" }` number
array keeps working.

### Worked examples

Two curves with a dashed month-end projection:

```json
{
  "id": "spend-by-day",
  "title": "Spend by day",
  "kind": "sparkline",
  "source": { "type": "static" },
  "mapping": { "series": "series", "labels": "labels" },
  "chart": {
    "height": 160,
    "showTooltip": true,
    "y": { "format": "currency", "ticks": 4 },
    "series": [
      { "key": "actual", "label": "Actual", "color": "var(--chart-1)", "type": "line" },
      {
        "key": "projection",
        "label": "Projection",
        "color": "var(--chart-2)",
        "type": "line",
        "dashed": true
      }
    ]
  }
}
```

Pushed data for it:

```json
{
  "series": { "actual": [40, 72, 91, 128], "projection": [48, 80, 120, 174] },
  "labels": ["1", "8", "15", "22"]
}
```

Stacked bars:

```json
{
  "id": "spend-stack",
  "title": "Spend by kind",
  "kind": "sparkline",
  "source": { "type": "static" },
  "mapping": { "series": "series" },
  "chart": {
    "type": "bar",
    "y": { "format": "currency", "ticks": 3 },
    "series": [
      { "key": "servers", "label": "Servers", "stack": "cost" },
      { "key": "volumes", "label": "Volumes", "stack": "cost" }
    ]
  }
}
```

A reference line:

```json
{
  "id": "spend-threshold",
  "title": "Spend against budget",
  "kind": "sparkline",
  "source": { "type": "static" },
  "mapping": { "series": "spend" },
  "chart": {
    "type": "area",
    "y": { "format": "currency", "ticks": 4 },
    "reference": [{ "value": 120, "label": "Budget", "color": "var(--chart-4)" }]
  }
}
```

## Example: live ExampleCloud servers

Give the container the token (in `docker-compose.yml` under `environment`):

```yaml
HCLOUD_TOKEN: "${HCLOUD_TOKEN}"
```

Then ask the agent for a "Live servers" table and the monthly cost. It calls:

```json
{
  "id": "example-cloud-servers",
  "title": "Live servers",
  "kind": "table",
  "source": {
    "type": "poll",
    "intervalSec": 60,
    "script": "const res = await fetch(\"https://api.example-cloud.cloud/v1/servers\", {\n  headers: { Authorization: `Bearer ${env.HCLOUD_TOKEN}` },\n});\nif (!res.ok) throw new Error(`ExampleCloud API ${res.status}`);\nconst { servers } = await res.json();\nreturn servers.map((s) => ({\n  name: s.name,\n  status: s.status,\n  type: s.server_type.name,\n  ip: s.public_net.ipv4.ip,\n}));"
  },
  "mapping": {
    "rows": "$",
    "columns": {
      "Name": "name",
      "Status": "status",
      "Type": "type",
      "IP": "ip"
    }
  }
}
```

```json
{
  "id": "example-cloud-cost",
  "title": "ExampleCloud monthly cost",
  "kind": "stat",
  "source": {
    "type": "poll",
    "intervalSec": 300,
    "script": "const res = await fetch(\"https://api.example-cloud.cloud/v1/servers\", {\n  headers: { Authorization: `Bearer ${env.HCLOUD_TOKEN}` },\n});\nif (!res.ok) throw new Error(`ExampleCloud API ${res.status}`);\nconst { servers } = await res.json();\nconst total = servers.reduce((sum, s) => {\n  const price = s.server_type.prices.find((p) => p.location === s.datacenter.location.name) ?? s.server_type.prices[0];\n  return sum + Number(price.price_monthly.gross);\n}, 0);\nreturn { total: `€${total.toFixed(2)}`, servers: `${servers.length} servers` };"
  },
  "mapping": { "value": "total", "label": "servers" }
}
```

and places them:

```json
{
  "sections": [
    {
      "title": "ExampleCloud",
      "widgets": [
        { "id": "example-cloud-cost", "span": "third" },
        { "id": "context", "span": "third" },
        { "id": "tokens", "span": "third" },
        { "id": "example-cloud-servers", "span": "full" }
      ]
    },
    { "title": "Agent", "widgets": [{ "id": "mcp", "span": "full" }] }
  ]
}
```

The cost is the sum of each server type's monthly gross price; it leaves out
traffic, volumes, backups and primary IPs.

`e2e/dashboard.e2e.ts` runs these widgets against a fake ExampleCloud endpoint in
`e2e/fake-model.mjs`, never the real API.

## Tests

- `e2e/dashboard.test.ts` (in `npm test`): paths, rendering of each kind,
  mapping errors, masking, the poll worker (fetch, env, prev, log, timeout,
  crash, size cap), visible-only polling, backoff and its single notice, tool
  validation and persistence.
- `e2e/dashboard.e2e.ts`: the fake model builds the ExampleCloud widgets and layout,
  which render at 1280 and 390 px; polling stops when the page is left and
  starts again on return; the card menu removes a widget.
- `PI_DASHBOARD_MIN_INTERVAL_MS` lowers the 30 s minimum. It is meant for tests.
