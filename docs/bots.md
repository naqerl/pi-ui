# Bots

A bot is a durable, named agent with its own system prompt, its own tool
allowance and its own conversation in `DATA_DIR/bots/<id>/`. The dashboard lists
every bot; opening one opens its chat. The chat runs on the same core as the main
chat (transcript rows, scroll restore, run status), so a bot differs from the
main chat only by its prompt, its tool set and its working directory.

The shipped definition is the **Job hunter**: it reads job pages and
repositories, verifies what is still open and answers with a ranked shortlist.
It never applies, submits a form, logs in, touches the task ledger or proposes
work. The store persists only its stored tool names — `read`, `bash`, `write`
and `edit` — and the browser server's tools are added when the bot is served.

## The shell is a real privilege grant

`bash` runs as the server user, with the same filesystem, network and
credentials the server process has. There is no container around it, so it can
read anything the server can read, including the mounted agent directory and
`mcp.json`. The definition tells the bot to stay in its workspace, and the file
tools below are confined, but `bash` itself cannot be confined this way.

To remove the privilege, PATCH the bot without `bash`:

```sh
curl -X PATCH http://localhost:3000/api/bots/job-hunter \
  -H 'content-type: application/json' \
  -d '{"tools": ["read", "write", "edit"]}'
```

A PATCH reconfigures the open session, so the change applies to the next
message. Removing `bash` also removes the clone step; the bot then only reads
what is already in its workspace.

## The workspace

Every bot works in `DATA_DIR/bots/<id>/workspace`, created when its session
opens, and that directory is the conversation's `cwd`, so `bash` starts there.
`read`, `write` and `edit` refuse an absolute path and any `..` escape that
resolves outside the workspace with a `BotPathNotAllowedError` (code
`path-not-allowed`) that names the workspace. A relative path such as `x.md` or
`notes/x.md` is inside it.

`read` is confined on purpose: a browser-enabled bot that can read arbitrary
paths can lift `mcp.json` credentials, and a job hunt needs no file outside its
workspace. To give the bot a CV or a brief, write the file into the workspace.

## Browser tools

The bot lane installs the MCP runtime's installed tools from the server named
`browser` (`PI_BOT_BROWSER_MCP` renames it). Tool names keep their real MCP
form, `<sanitized server>__<tool>`, exactly as the main chat shows them:
`browser__browser_navigate`, `browser__browser_snapshot`, and so on. There is no
wildcard and no second naming scheme, and no other MCP server's tools are
installed or allowed.

Configure a browser MCP server in
`${PI_CODING_AGENT_DIR:-~/.pi/agent}/mcp.json` under `mcpServers`:

```json
{
  "mcpServers": {
    "browser": {
      "command": "npx",
      "args": ["-y", "@playwright/mcp@latest", "--headless"]
    }
  }
}
```

The grant follows the server: as soon as `mcp.json` has a `browser` entry, the
bot's allowance and every `/api/bots` response list that server's concrete tools;
with no such entry they list the four stored names alone. A bot takes a snapshot
of the installed browser tools when its session opens, so a newly configured or
changed server is picked up on the next open — a definition PATCH reconfigures
the session, and a server restart covers the rest.

With no browser server configured the bot has no way to fetch a page. Its
definition then says which sources it could not reach and what went unchecked,
and it presents no company, link or salary instead of inventing a listing. That
is the intended answer, not a failure to retry.

## Browser rules

The Job hunter reads and searches only. It must never apply, submit a form, log
in, create an account or send anything through the browser; the operator applies.
A posting that needs an account to see its detail is reported with a caveat
instead.

## Resetting a bot

`POST /api/bots/:id/chat/reset` clears that bot's durable conversation and
answers with the fresh snapshot. It touches no other bot and never the main
chat. The workspace files are left in place, so notes and clones survive a
reset; delete the workspace directory if they should not.

## Migration

`bots.json` is written with `version: 2`. On load, a `job-hunter` entry whose
prompt and tools are exactly the old triage default is replaced by the shipped
job-finder definition: `createdAt` is kept, `updatedAt` is bumped, and the whole
document is rewritten through `writeJsonAtomic`. An entry the operator edited is
left byte-identical and one log line reports the skip.

Do not hand-edit `DATA_DIR/bots.json`: update the live record with
`PATCH /api/bots/job-hunter`, which also reconfigures the open session.
