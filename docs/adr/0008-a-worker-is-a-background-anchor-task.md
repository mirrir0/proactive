# 0008 — A Worker is a background anchor task owning a conversation

## Status
Proposed. Completes ADR 0007's Worker half; retires what ADR 0001 decided about
process isolation. `docs/durable-migration.md` carries the phase that implements
it.

## Context

ADR 0007 decided that a Worker becomes a task-owned conversation, and that
`process-manager.ts`, `ipc.ts` and the pm2 topology are deleted. It did not
decide the part that turns out to be the whole problem: **how the ownership is
anchored** so that a dispatch returns at once, and the Worker outlives the run
that started it.

Three facts constrain the answer.

**A dispatch must not block.** `dispatch_task` returns a card and the person is
told the answer will arrive. A Worker that the tool call awaits is the foreground
subagent pattern, and it would make every dispatch as slow as the work.

**A stop must not cascade across chats.** `stopThread` stops the work in *that*
conversation. A Worker owned by the Router's run would be aborted by it — a stop
in one chat killing another chat's task.

**`background: true` is conversation-owned only.** `TaskOptions.background` is
documented as "conversation-owned tasks only: excluded from ordinary idle waits,
conversation aborts, and cascades". A task owned by the dispatching tool call
cannot have it.

So a Worker needs an owner that is *in* the Router's conversation (to be
conversation-owned and therefore backgroundable) and *not* the Router's run (so
the run ending, or being stopped, leaves it alone).

## Decision

**A dispatch creates a background anchor task in the Router's conversation, and
that anchor owns the Worker's conversation.**

`dispatch_task` commits one task and returns its id:

```
api.createTask(WorkerTask, brief, {
  ownership: { kind: "conversation" },   // the Router's conversation
  background: true,                      // excluded from its idle waits and aborts
}, context)
```

`WorkerTask` is a `defineTask` with four phases, each committed, so a restart
resumes at the last one:

1. **`prepare`** — find the child conversation by memo, or create it with
   `ownership: { kind: "task", taskId: <anchor> }` and the Worker's own agent:
   model, tool list, instructions, and `cwd`. The child id goes in the
   checkpoint.
2. **`run`** — `runtime.conversation(child)`, then one submission carrying the
   brief (`src/task-message.ts`, unchanged), then `wait`. A Worker is one run.
3. **`report`** — admit a **follow-up** into the parent conversation, carrying
   the conclusion. The Router's next run sees it, which is what
   `CONTEXT.md` already says a conclusion is.
4. **`done`** — commit the terminal outcome with the conclusion as its result.

The hand is a `Harness` concern, not a Worker-process concern. `HarnessOptions.env`
is called per conversation with that conversation's `cwd`, so one function maps a
Worker's conversation to its hand's `ExecutionEnv` and the Router's to none. A
Worker runs on a hand because its conversation says so, not because a process was
spawned with a spec file.

`stop_task` is `harness.abortTask(anchorId)`. A Worker's crash is a task fault,
and its conclusion carries the run's `runFailure`. The dashboard reads
`harness.watchTaskGraph()` and `pi.live` where it read `pm2 ls`.

## Alternatives considered

- **The foreground subagent** (the library's `subagent` tool): the tool awaits the
  child and returns its answer. Simplest, and wrong for this product — a dispatch
  would block for the length of the work, and the person would get no card.
- **A task-owned Worker, anchored to the tool call.** No `background` flag is
  available, so the Router's abort and idle wait both reach the Worker: a stop in
  one chat kills another chat's task.
- **Keep pm2 for Workers and add conversations inside them.** Two lifecycles for
  one concept, two vocabularies, and the durability model ADR 0007 exists to
  unify is still split.

## Consequences

- `process-manager.ts`, `ipc.ts`, `worker-main.ts` and `worker.ts` are deleted
  with their tests. `ecosystem.config.cjs` keeps the daemon and loses every
  `mir-worker-*` app; `index.ts` keeps `pm2` for `start`/`stop`/`restart` only.
- **The liveness signal changes.** A Worker no longer heartbeats over a socket:
  `pi.live` is the record of what it is doing, and a task whose run has made no
  progress is what the Watchdog looks for instead of a stale heartbeat. The
  Watchdog's `stale heartbeat means stop the task` becomes a task inspection.
- **The conclusion path changes shape.** It was an `InboxItem`; it is now a
  follow-up submission in the Router's conversation. `RouterLayer` loses
  `handleWorkerConclusion`, `handleWorkerStatus`, `handleWorkerHello`,
  `handleWorkerDisconnect`, `handleWorkerDelta`, `failWorker`, `reapWorker`,
  `persistWorker`, `spawnWorker`, `drainDispatchQueue`, `pendingSpawns`,
  `helloTimers`, `deltaBuffers` and `streamedByWorker`.
- **Isolation is weaker and the trade is deliberate.** A Worker no longer has a
  process boundary: a Worker that loops is a task the Watchdog aborts, not a
  process pm2 kills. What remains is the hand — execution still happens on
  another machine under another policy — and the checkpoint, which is what ADR
  0001's process boundary was standing in for.
- A Worker's tools are the child conversation's `agent.tools`, so capabilities
  narrow a list rather than filter a tool surface at spawn time. The hand's
  policy is still the boundary for what those tools may touch.
- `release_event` and `unsubscribe_thread` stay tool calls on the child, so the
  pass-through path ADR 0002's subscriptions describe is unchanged.
