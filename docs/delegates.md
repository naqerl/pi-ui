# Sub-agents

The chat routes work instead of doing it. Questions, lookups and short
explanations stay in the chat and come back in a line or two. Anything that
edits files, runs a build, test or host command, or would outlive a short
exchange goes to `acp_delegate` in the same turn. The chat names the
deliverable, ends its turn, and never waits for or redoes the sub-agent's work.
One chip arrives when the turn finishes.

## What the chat cannot do

The chat has no `read`, `write`, `edit`, `bash` or `job_start` tool. It cannot
open a file, run a command, build, test or inspect the host, and there is no
fallback that restores those tools. It answers from its own conversation, the
memory tree, the task ledger and the dashboard, keeps those surfaces up to date,
and hands a file, a command or a host to a sub-agent with `acp_delegate`. Plan
runs, sub-agents and bots keep their own tool allowances.

Because the chat declares no `read` or `bash`, the coding agent drops its skills
block by construction. The chat cannot open a `SKILL.md`; it names the skill in
the delegate prompt, and the sub-agent's prompt lists the skills with absolute
paths and can read them.

## Two context modes

`acp_delegate` takes `context: "inherit" | "brief"`. The default is `inherit`.

`inherit` transports the chat's real model context into the delegate. The
delegate's opening entries are the chat's `ContextView` entries up to the
operator's newest message, one entry per parent entry carrying that entry's
contribution and kind. There is no summary and no model call, so the delegate
starts with the request, the paths that were read and the constraints that were
agreed. The prompt can therefore be one line, such as "add the third series".

`brief` is the old blind start. Nothing is transported, the whole goal must be
in the prompt, and no engine read tools are registered. Its conversation is
fully isolated and engine-free.

The cut is the newest entry whose contribution holds a user message. Everything
up to and including it is inherited. The main agent's own current-turn tool
calls sit after the cut and are deliberately excluded, so a delegate never
starts on an assistant message waiting for a tool result. A chat with no
operator message seeds nothing and the tool result says so.

## Why the context is transported

The delegate lifecycle already lives in `data/delegates/<id>/pi.sqlite3`:
restart, eviction, result and activity files, and per-delegate usage all build
on that database. A fork co-located in the chat's database would have to redo
all of it, so the seed is written into the delegate's own conversation in one
commit before `current.json` points at it. A crash before the commit leaves
nothing to reuse, and the restart seeds again instead of half-forking. A run
that already has its conversation is never seeded again, and
`acp_delegate_continue` keeps the mode and never re-seeds.

The seed is visible in the tool result and the chip: inherited entries,
characters and the engine state. An oversized inheritance is compaction's
problem, not a character cap here. The store keeps tool output uncompressed
while the chat's own requests are compressed on the wire, so the engine fork and
the delegate's own compaction settings are what shrink the first request.

## The engine conversation is forked at the same cut

Billion-context keeps a compressed conversation per conversation id. The bridge
`forkConversation({ parentId, childId, branchPoint })` snapshots the parent,
forks the child at the branch point and registers the child identity. The seed
is a replay of stored entries; the fork only aligns the engine's view of those
same messages, so the delegate can also recall what compression folded away.

The request is `POST /__bili/plugin/fork` with `protocolVersion: 2`, the child
id, the parent revision, the branch point's message count and order hash, the
snapshot's own ordered prefix and `idempotencyKey: fork:<childId>`. The child is
always the delegate's own id, never the parent's.

The fork is best effort. `PARENT_NOT_FOUND`, `SNAPSHOT_UNAVAILABLE`,
`CHILD_CONFLICT`, a timeout or a disabled engine leave the child cold: the
delegate still starts with the full transported transcript, and the tool result
says which happened. A pi-durable compaction of the delegate moves its head
marker, so the new head is forked from the previous child at that child's full
raw prefix, never at the compacted message count; fork lineage is transitive. A
seed that dropped a dangling tool call cannot name a matching parent prefix, so
its fork is marked degraded instead of sending a short prefix. A degraded
re-fork leaves the delegate cold, never truncated.

## Two identities over one engine

The chat and every delegate have their own billion-context identity. A delegate
adopts a head-scoped id from `biliIdentityForHead` against its own
`data/delegates/<id>/current.json`, registered like the chat's identity.
Model metadata (model, context window, max output) travels with the delegate's
async scope rather than the process-global setting, because a delegate may run a
different model than the chat and the engine sizes compression from it. With the
engine disabled, both modes still run: `brief` is unchanged and `inherit` is
cold.

An `inherit` delegate registers the engine read tools from the manifest:
`bili_search_context`, `bili_decompress` and `bili_status`, scoped by its own
conversation id. It never registers `bili_compress`; the delegate's state stays
predictable.

## The blocked-report contract

A sub-agent does not ask the operator a question. If it cannot choose between
two paths, its report opens with `BLOCKED:` followed by the question. The chip
carries that text to the chat, and the chat relays it in one line instead of
re-deriving the situation.

## What does not move

The delegate prompt, chip format and `parseNotice` are stable. The concurrency
cap, queue order, cancel, boot notices, result and activity files,
`hasDatabase`/eviction and per-delegate token accounting are unchanged.
