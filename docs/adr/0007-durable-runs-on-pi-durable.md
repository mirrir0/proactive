# 0007 — A run is a durable conversation, not a pm2 process

## Status
Accepted (2026-11-24). Supersedes ADR 0001 for the Worker topology; leaves ADR 0002
standing for the trigger log and the task table. `docs/durable-migration.md` carries the
phases that implement it, and phase 3 is the one that carries the Worker half.

## Context

ADR 0001 answers one question: *what makes a Worker survive a crash?* Its answer
is a separate OS process under pm2, with a Unix-socket control channel between
the daemon and each Worker. That decision bought real isolation and real process
tooling, and it cost a spawn per task, a hand-written protocol, and a second
failure model next to the Router's.

Three things have since made that answer the wrong one for this codebase.

**The Router's own unit has no model.** `CONTEXT.md` defines a Turn as "one
`prompt` + settle". In the vocabulary of the library the Router is built on, that
is a **run** — the turns from an input to its final answer — and a **turn** is
one model response and its tool calls. mir has no model of a turn at all, and the
cost is concrete rather than theoretical:

- `TurnState.captured` is an append-only concatenation of every assistant text
  delta across every turn of a run, and the fallback reply delivers it. A run
  that narrates, calls a tool, and never calls `respond_*` sends the person a
  stitched non-answer.
- `AgentSession` emits `agent_end`, `queue_update`, `compaction_start/end` and
  `auto_retry_start/end`. The Router subscribes to two event types and writes
  state from one, so a run that retried three times or compacted its context is
  indistinguishable from one that did not.
- There is no per-run turn cap. The only guard is a five-minute wall clock.
- `session.steer()` and `prompt(…, { streamingBehavior })` exist and are never
  called, so a person typing while the Router works waits for the next run.

**The dependency is already declared and unused.** `@earendil-works/pi-durable`
is in `package.json` and imported by nothing; `@earendil-works/pi-coding-agent`
does not depend on it. It is a sibling harness, not a lower layer.

**It answers ADR 0001's question differently.** A `pi.generation` task is a
durable state machine that saves a checkpoint at every phase — `prepare`,
`request`, `retry`, `poll`, `tools`, `finish`, `drain` — so a restarted process
continues from the last one. A conversation can be owned by a task and driven
through `api.conversation(id)`, which is the documented subagent pattern. The
Worker's isolation therefore comes from durable state and replay rather than from
a process boundary.

Two durability models in one repository is the state that cannot be maintained:
each has its own vocabulary, its own failure reasons, and its own answer to
"what happened to that task".

## Decision

**A run is a durable conversation.** The Router and each Worker become
conversations in one `Harness`:

- One `Conversation` per **Thread**. The transcript *is* the conversation, so the
  per-run reconstruction of it (`conversationBlock`, its 1,200-entry scan, its
  6,000-character budget, its truncation instruction) is deleted.
- A **submission** replaces an inbox item, with the library's modes: a person's
  message that arrives while a run is in flight **steers** it
  (`whenBusy: "steer"`); a Worker's conclusion is a **follow-up**.
- The run's facts live in committed documents, not in fields on a class: turns,
  the answer entry, compactions, retries and the reason a run ended without one
  are `pi.live`; mir's own rule — one reply per run, none after a dispatch — is a
  `mir.run` document written in the same commit as the reply it refuses.
- A Worker is a **task-owned conversation**, driven through
  `api.conversation(id)`. `process-manager.ts`, `ipc.ts` and the pm2 topology are
  deleted, together with the control-channel protocol and its versioning surface.
- A hand is an **`ExecutionEnv`**. The built-in `read`, `write`, `edit` and
  `bash` tools reach the machine through the hand, and `hands/tools.ts` is
  deleted. Every guarantee stays enforced on the hand: the roots, the executable
  allowlist, the sandbox, the network policy, deadlines and output caps. A
  policy the brain could widen is not a policy.

The trigger log stays in `mir.sqlite` per ADR 0002. Turning it into submissions
with `requestId` idempotency is a later decision, and it revisits that ADR rather
than this one.

## Alternatives considered

- **Deepen the Router's turn into a module without changing the library.** The
  smallest change, and it fixes none of the four defects above: the concatenated
  fallback, the invisible turn boundary, the missing turn cap and the absent
  steering are all consequences of not having a turn, not of where the code sits.
- **Adopt `pi-durable` for the Router only, and keep pm2 for Workers.** Keeps ADR
  0001 intact, and is a defensible first landing. Rejected as the end state
  because it leaves the repository with two durability models and two words for
  one concept — the drift this ADR exists to end.
- **Keep the process boundary and add checkpointing by hand.** Re-implements the
  thing the declared dependency already provides, in a form nobody else tests.

## Consequences

- A run survives a restart mid-answer: it resumes at its checkpoint, or ends
  `unanswered` with a reason (`interrupted`, `orphaned`, `restart_limit`). The
  boot-time "recovery notice" becomes the library's `runFailure`.
- `CONTEXT.md` and `skills/` change: **Turn** is redefined as one model response
  and its tool calls, **Run** is added as the unit mir calls a turn today, and
  the two skills that say "your turn ends and its conclusion arrives as a new
  turn" say "run". This is a product change: those are the model's instructions.
- The Router loses `pm2 ls` and `ps` as its window on Workers. Its replacement is
  `harness.watchTaskGraph()` and the committed `pi.live` view, which the
  dashboard already has a reason to read.
- A Worker is no longer isolated by a process boundary. A runaway Worker is a
  task whose tool calls the Watchdog aborts, not a process pm2 kills. The
  isolation that remains is the hand: execution still happens on another machine,
  under another policy.
- Deleted: `src/process-manager.ts`, `src/ipc.ts`, `src/hands/tools.ts`, and
  roughly 1,500 lines of `src/router.ts`. Added: a harness client, five
  extensions, one document, and every tool rewritten against pi-durable's
  `defineTool` — which is not pi-coding-agent's, so `promptSnippet` and
  `promptGuidelines` become `section()`s.
- The daemon must own the `Harness` for its lifetime, and `resume()` must run at
  boot before anything can submit. A storage failure at open is now a start-up
  failure rather than a degraded mode.
