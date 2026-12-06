# Bots

A bot is a durable, named agent with its own system prompt, its own tool
allowance and its own conversation in `DATA_DIR/bots/<id>/`. The dashboard lists
every bot; opening one opens its chat. The chat runs on the same core as the main
chat (transcript rows, scroll restore, run status), so a bot differs from the
main chat only by its prompt, its tool set and its working directory.

The shipped definitions are the **Job hunter** and the **Storyteller**. The
Job hunter reads job pages and repositories, verifies what is still open and
answers with a ranked shortlist. It never applies, submits a form, logs in,
touches the task ledger or proposes work. The store persists only its stored
tool names — `read`, `bash`, `write` and `edit` — and the browser server's
tools are added when the bot is served.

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

## Storyteller

The Storyteller is a writing coach. It interviews the operator about what they
want to write, keeps their own words in `fragments.md`, and grows `draft.md`
one block at a time. It does not write the piece for them and it does not
invent material: a missing piece is named and asked for, and the draft stays
untouched while the gap is open. Its stored allowance is `read`, `write`,
`edit`, `bash`, `memory_find`, `memory_read`, `memory_grep`, `memory_status`
and `memory_write`, plus the browser server's tools under their real MCP names.
`propose_task` and every `task_*` tool stay outside the allowance and are
refused by name.

### The two artefacts

Both live in `DATA_DIR/bots/storyteller/workspace`, which is the bot's shell cwd
and is host-visible under the work mount:

- `fragments.md` holds one block per operator message, starting with the first,
  in arrival order, separated by `---`. The bot adds no heading, title, summary
  or edit to them.
- `draft.md` grows one block per turn. The bot does not rewrite it wholesale,
  so the earlier blocks stay visible.

The bot cannot write into the operator's repository. To publish the draft, open
the main chat and ask it to read `DATA_DIR/bots/storyteller/workspace/draft.md`
and put it in the repository. The main chat has the repository tools; the bot
only has the workspace.

### Memory

The Storyteller has the same five memory tools as the plan agent. A note it
writes about the operator's voice goes through the same write path, invalidates
the shared snapshot and is recomposed into the bot's instructions before its
next turn. The main chat sees the same memory at its next turn, so a voice rule
is written once, not copied into every prompt. Its memory and the interview are
the only sources of the operator's voice: there is no samples directory. To mine
a past post, paste it into the chat and it becomes a fragment like everything
else.

### The shell

`bash` runs as the server user, with the same filesystem, network and
credentials as the server process. To remove it, PATCH the Storyteller without
`bash`; the browser tools are still derived from the MCP server, not stored:

```sh
curl -X PATCH http://localhost:3000/api/bots/storyteller \
  -H 'content-type: application/json' \
  -d '{"tools": ["read", "write", "edit", "memory_find", "memory_read", "memory_grep", "memory_status", "memory_write"]}'
```

### The skill file

The method is one file, `skills/storyteller/SKILL.md`, read server-side when the
session opens. In the repository it sits at the root; in the image it is
`/app/skills/storyteller/SKILL.md`. `PI_BOT_SKILLS_DIR` overrides the root for a
test or a mounted tree. An edit changes the next session, not a session that is
already open. If the file is missing, one log line says so and the framing
prompt's own rules still hold, so the interview still comes before any draft.

The file is a real `SKILL.md` with `name` and `description` front matter, so the
main chat can use the same method. Copy it into the mounted agent skills
directory yourself; pi-ui never writes into the mounted agent dir:

```sh
mkdir -p "${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}/skills/storyteller"
cp skills/storyteller/SKILL.md "${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}/skills/storyteller/SKILL.md"
```

### Reset

`POST /api/bots/storyteller/chat/reset` clears its durable conversation and
answers with the fresh snapshot. `fragments.md` and `draft.md` stay in the
workspace; delete `DATA_DIR/bots/storyteller/workspace` to start the writing
over too.

## Resetting a bot

`POST /api/bots/:id/chat/reset` clears that bot's durable conversation and
answers with the fresh snapshot. It touches no other bot and never the main
chat. The workspace files are left in place, so notes and clones survive a
reset; delete the workspace directory if they should not.

## Migration

`bots.json` is written with `version: 3`. On load, the store reads the document's
version and applies every missing migration in order, then writes the whole
document once through `writeJsonAtomic`:

- **2**: a `job-hunter` entry whose prompt and tools are exactly the old triage
  default is replaced by the shipped job-finder definition. `createdAt` is kept
  and `updatedAt` is bumped; an entry the operator edited is left byte-identical
  and one log line reports the skip.
- **3**: the shipped Storyteller is added if it is not already there. Every
  operator-edited definition keeps its fields.

A file already at `version: 3` is never migrated, so deleting the Storyteller
from a current store does not resurrect it on the next load.

Do not hand-edit `DATA_DIR/bots.json`: update the live record with
`PATCH /api/bots/job-hunter`, which also reconfigures the open session.
