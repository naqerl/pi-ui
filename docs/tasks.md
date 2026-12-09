# Tasks

The tasks page is a shared todo ledger. Open work is grouped by project, A–Z,
with "No project" last.

## Recent tasks

Ctrl+Tab moves to the Tasks page and opens the task that was open before the
current one, which is the next older entry in a per-browser ring of recently
opened tasks; Ctrl+Shift+Tab walks the same ring toward the newest. Ctrl+O is
the Ctrl+Tab alias and Ctrl+I is the Ctrl+Shift+Tab alias. Both ends wrap, so at
the newest entry Ctrl+I opens the oldest one and at the oldest Ctrl+O opens the
newest one, and a two-entry ring toggles on either key. Every press commits at
once, so the detail opens on the keypress instead of waiting for a key release.
A small pill above the page reads `n/total`, the title, the project and the task
id until 1.4 s after the last press.

The ring holds only tasks opened in this browser, most recent first, capped at
12 ids and stored in `localStorage` under `pi-ui:recent-tasks`. A card tap, a
deep link, a task chip in the chat and a newly created task all count; there is
no server-side recency fill. It survives a reload, is shared by every task on
this origin, and skips ids the ledger no longer has. Done tasks stay in it. Each
open moves an existing task to the front; reopening the front entry does not
write again.

Cycling must not reorder itself: opening a task moves it to the front, so a
naive read on every press would bounce between two tasks. The switcher keeps a
session-long position — the ring as it was and the index it last landed on — and
each press advances that position. The position has no expiry; no elapsed time,
including the pill's 1.4 s timer, touches it. Opening a task by hand clears it,
so the next press starts from the task the operator just picked; closing the
detail clears it too, so the next press opens the most recent entry again. A
stale position whose entry is no longer the open task or has left the ledger is
re-based the same way.

A normal browser tab reserves Ctrl+Tab and Ctrl+Shift+Tab for its own tab strip
and never delivers them to the page; the installed PWA has no tab strip and
does. That is why Ctrl+O and Ctrl+I exist: Ctrl+O is the backward binding that
works in a plain tab, and Ctrl+I is the forward binding. On Windows and Linux,
Chrome may open its file dialog on Ctrl+O before the page sees it, so Ctrl+O is
the less reliable backward alias. With fewer than two ring entries, and when
the step would land on the task already open, all four keys stay with the
browser.

## Full screen

`/fullscreen` in the task composer hides the task list and the planning chat so the
open task's body owns the page width. It only exists on a wide viewport (1024 px
and up) with a detail open; elsewhere the palette still lists it, dimmed with
`desktop only` or `no task open`, and Enter runs nothing. An unavailable command
leaves the typed text in the composer, and the browser's own full-screen API is
never called. The mode is a layout state: no URL, no history entry, no stored
preference.

The side list and the chat column stay mounted and are hidden with `hidden` and
`inert`, so the planning session, its scroll position and the task dock keep
their state; the list's scroll position is restored when it returns. On a
narrow viewport the split is a stack and the command is unavailable.

Three things leave the mode: Escape, the cross in the details bar, and the same
command again. Escape is layered — the composer palette, an open menu or dialog,
and an inline title or body edit each consume it first — so one press never
closes two things. Leaving full screen keeps the detail open; the next Escape
closes it. The corner cross becomes the exit control while the mode is on, and
switching tasks with Ctrl+Tab keeps the body at full width.

## Plan surface

A task's plan has one scrolling surface: the plan card on a wide screen and the
Plan tab's section on a phone. That element carries `data-plan-scroll` in both
layouts, and nothing between it and the text scrolls on its own. The open
question set is the first block of that card, on the card's own background and
padding, so the questions and the body move together instead of competing for
height. Subtasks, attachments and the meta cards stay pinned above the card.

## Draft planning

The create composer's status row has a `Plan task` toggle, on by default and remembered for
the browser session when the operator turns it off. With it on, submitting creates the task in the
`planning` state and starts its plan run with the composer text as the task body. The draft is not
open work: idle nudges ignore it, `task_working` refuses it, and it waits in the Drafts section
until a human approves it. Its list card says `Planning` while the plan agent is live and
`Waits approval` once the run stops, so the tag never claims the operator's turn during a run. The
agent's `task_list` hides drafts unless it asks with `includePlanning: true`.

`propose_task` takes one `prompt` and always stages the same draft: the prompt is saved as the
draft's body and its plan run starts, but the draft is inserted once with the placeholder title
`Proposed <id>`. Its plan agent names it by calling `edit_task` with one line of at most 120
characters; until then the placeholder stays visible, and the operator can name it with the
detail header's inline title editor. The operator approves the draft once the body is ready. A
draft the operator creates with the composer's `Plan task` toggle is different: it keeps the text
the operator typed as its title, and its plan agent is not asked to rename it. An optional
`project` and existing image `attachments` carry over. There is no rationale, body or flag to
pass. A follow-up proposed by a plan agent becomes its own planning draft with its own plan
agent. If the plan run fails to start, the draft is still saved as `Proposed <id>` and the tool
reports that the run did not start and the operator should name it.

## Finished work and the archive

The ledger cap in `src/server/tasks.ts` is 500 _unfinished_ rows: `unfinishedCount` counts every
status except `done`, and both insert paths check it. Finished history therefore never makes a
proposal, blocker or draft fail with `Task list is full`; a legacy ledger with hundreds of done rows
accepts new work unchanged. The cap still bounds active storage, so this is not an unbounded list.

The operator can retire finished work from the done section with `Archive finished`. That presses
`TaskStore.archiveDone`, which writes every `done` row to `DATA_DIR/tasks-archive.json` and removes
it from `tasks.json` in the same commit; open, working, blocked, proposed and planning rows are not
touched. The archived rows keep their title, body, completion evidence, project and reopen history.
They are readable through `GET /api/tasks/archive` and searchable by the archive search field (the
same endpoint narrows with `?q=`). The button calls `POST /api/tasks/archive`; there is no agent
tool for archiving, because the ledger exists to keep work human-approved and an agent may only
propose retiring work for the operator to press. A finished task that is still referenced as a
blocker keeps that reference across the archive and a reload, so the active set does not change.

Raising the cap and paginating (option d) loses because it leaves the write-once failure in place
at the next ceiling while making every reader page a growing history. Age-based retention (c) loses
because a fix would silently delete a task the operator may still need to cite. Counting only
non-done rows (b) alone leaves finished work in the active list forever; the archive adds the
operator-controlled retirement that keeps the active set readable while preserving the history.

## Depends on

A task's dependencies are its `blockedBy` ids. The relation is printed as `depends-on=` in
the ledger and in every task tool: the ledger line shows every stored dependency, with `(done)`
marking a satisfied one, and `task_view` shows both directions as `depends-on=` and `required-by=`
with id, status and title. There is no separate reverse field; "required by" is derived.

A dependency gates while its status is `open`, `working` or `planning`. `done`, `backlog`,
`proposed` and a missing id are not gates, and one predicate in `src/shared/tasks.ts` keeps the
ledger, task state, index and idle nudges in agreement. `task_depends` replaces a task's whole
dependency list (an empty list clears it) and refuses an unknown id, a self-dependency, a proposed
or backlog dependency, and any cycle with 409 and nothing written. A cycle message names the path,
for example `Blockers would cycle: a1 → b2 → a1`. `task_block` still creates a new task that gates
an existing one.

Starting a task with a pending dependency is refused before any write. The refusal states the law —
a task may only start after every task it depends on is implemented and marked done — then lists
each pending dependency as `id status title`, notes when one is still being planned and waiting for
approval, and names the two ways forward: implement and `task_done` those ids first, or correct the
order with `task_depends`. A satisfied dependency never refuses, and `task_done` is never gated:
dependencies gate starting, not finishing.

The plan agent reads before it designs. It lists the other tasks in its project with `task_list`,
opens related ones with `task_view`, and aligns by naming the shared module, API or type and the
order in which both tasks land instead of designing a second mechanism. It records a real ordering
with `task_depends` in one direction only; a task still in `planning` is read to avoid conflict, not
treated as approved work whose outcome the design can assume.

Plan sessions install one scoped `createTaskTools` factory. With a scope, `task_list` lists every
task in the planned task's project, including planning drafts and proposed ideas marked "not
approved"; when the planned task has no project it lists every project and names the project on
each line. Scoped `task_view` refuses ids outside that project, and scoped `task_depends` accepts
only an ordering that involves the planned task in either direction.

## Release

`task_release` moves a working task back to `open` and records `releasedAt` and `releaseReason`,
which the task details show; only a working task can be released. A release means the work is
parked — queued, scheduled or waiting on another task. The idle nudge treats a released task as
parked: it is left out of open work and of the status check until `task_working` marks the task
working again, which clears both release fields. A task that depends on a released task is still
blocked by it, so the "nothing is unblocked" sentence may name the released id as a blocker. A
reopened task is not released: reopen is a human saying the work is live again, so it is offered
as open work and is never named by the status check.

## Planning chat

The list composer is gone. A plus-sign button in the dock creates an untitled
task ("New task") and opens its detail. Each task has its own plan-mode agent
session, separate from the main chat:

- The agent may only use `bash`, `read`, and one `edit_task` tool bound to that
  task. The system prompt forbids editing the workspace.
- Its job is to formulate the task and propose a design for how it would be
  solved. `edit_task` writes the title, markdown body, and optional project.
- The first message in the embedded chat can include an `@project` token (with
  the same autocomplete as before). That token is stripped from the text; if the
  title is still the placeholder, the first line becomes the title.
- Sessions persist under `DATA_DIR/task-agents/<taskId>/`. Every plan turn that
  was live when the server stopped is resumed automatically at boot, including
  runs on open and working tasks; a turn stopped before the restart stays
  stopped. Tasks and session directories with no run marker are opened lazily
  when their chat is viewed. Marking a task done stops a running turn but keeps
  the transcript (the composer is hidden until the task is reopened). Deleting a
  task stops the agent and removes its session files.

The task body is ordinary markdown. Fenced `mermaid` (or `pele`) blocks use the
same diagram renderer as the main chat.

### Plan context, compaction and loops

A plan conversation is bounded by pi-durable, not by billion-context. Its
harness opens with `compaction.enabled` and thresholds derived from the plan
model's context window (`planCompactionPolicy`): the summary replaces only the
transcript prefix before `keepRecentTokens`, the newest turns stay verbatim, and
the durable log keeps its own head, so a failed compaction leaves the
conversation it had. No plan request carries a billion-context identity — not
the task's own, not the main chat's, and not `current.json` — so the inline
engine never sees the request and never injects a compress instruction into a
plan turn. The plan transcript therefore shrinks the way the main chat's does:
the same builder drops the compacted prefix and keeps the recent turns, and the
operator can keep planning in the same task.

A plan run also stops repeating the same tool call instead of paying for it
forever. The plan harness installs `RepetitionGuard` as its own tool hooks — a
`beforeTool`/`afterTool` pair on the built-in tool task — so every model-issued
and nested call is counted, keyed by the tool name and its arguments with object
keys sorted (so the same call with a different key order is the same call). The
third identical call in a row gets a warning appended to its result, not built
over it, so a result that streams its text keeps that text. The fifth is blocked
before it runs, naming the tool, the count and the tools that are actually
available. The run then ends with a pi-ui run error — and an assistant row in
the transcript — that says "Send a message to continue". A call that ran for
five seconds or more (a wait or a poll) resets the count. When the provider's
own loop guard fires instead, its "Settings › …" text is never shown as it
stands: the run error and the transcript row both carry the same pi-ui
sentence, so the way out is a message, not a settings menu.

## Body shape

A planned body opens with an intent quartet, then the specification, in this order: `## Problem`
(one to three lines at most — what is wrong today and who feels it, in the operator's words),
`## Rationale` (one to three lines at most — why this approach beats the obvious alternative and what
it costs), `## Solution` (one to three lines at most — the change in plain terms, the shape of it rather
than its implementation) and `## Goal` (one sentence — the outcome). The quartet is mandatory for every
planned body, including a one-line chore, and it describes intent, not mechanics: no file paths, step
lists, code or diffs. The detail belongs in `## Requirements` (numbered invariants, each naming the
check that covers it), `## Scenarios` (Gherkin — copied from the project's `features/*.feature`
vocabulary when it has one, written out when it does not) and `## Architecture` (one bullet per module:
path and what changes). The plan prompt states the rule and `e2e/task-agent.test.ts` pins it;
`edit_task` accepts any body, because a plan saves skeletons on the way to the shape, and bodies
written before this change keep working with no migration.

## The compact task list

`GET /api/tasks/summary` returns every unfinished task as one short row, without
query parameters and in one response, with `Cache-Control: no-store`. It exists
for clients on a slow link — the Kindle reads it instead of the full state
document — so the payload stays a few kilobytes regardless of finished history.

```http
GET /api/tasks/summary
Cache-Control: no-store

{"tasks":[
  {"id":"a1b2c3d4","title":"Fix the Kindle timeout","project":"pi-ui","status":"open"},
  {"id":"e5f6g7h8","title":"Draft the archive note","status":"planning","planned":true}
]}
```

| Key       | Type                                                   | Present                                       |
| --------- | ------------------------------------------------------ | --------------------------------------------- |
| `id`      | string                                                 | always                                        |
| `title`   | string                                                 | always                                        |
| `project` | string                                                 | only when the task has a project              |
| `status`  | `proposed`, `planning`, `open`, `working` or `backlog` | always                                        |
| `planned` | `true`                                                 | only on a plan draft (`status` is `planning`) |

An absent key stays absent: no `null` placeholder is written for `project` or
`planned`. The row carries no body, rationale, completion evidence, attachments,
questions, reopen history, activity, tokens, cost or derived state. In
particular the derived Blocked and Working words are not here — the client
draws the ledger's own status word from this route and keeps `GET /api/state`
for anything finer.

Finished work is not in this route at all; it stays in `GET /api/tasks` and the
archive. The list is therefore independent of how much history the ledger has
accumulated, rather than capped or paged.

Rows follow the tasks page's order: proposals first in `proposedAt ?? createdAt`
order with ties by id, then plan drafts, open and working tasks, blocked tasks
and finally parked backlog. Project grouping (A–Z, no project last) stays the
client's job, as it is the page's. Both orderings live in
`src/shared/tasks.ts` (`byProposedAsc` and `compareTasks`) so the page and the
route cannot drift.

Measured on the operator's ledger (513 rows, 476 of them done) on 9 December
2026: 37 rows, 5,877 bytes, against 93,271 bytes for every row from
`GET /api/tasks`. `e2e/task-summary.test.ts` keeps the ceiling honest: a
200-task fixture must stay under 100 KB and under 1 KB per row.
