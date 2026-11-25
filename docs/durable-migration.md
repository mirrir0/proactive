# Migrating to durable runs

**Not canon.** This is a plan, not a description of the system as it is. When it
and the code disagree, the code is right. The decision it serves is recorded in
ADR 0007; the domain vocabulary it changes lives in `CONTEXT.md`.

The aim: a **run** becomes a durable conversation, a **Worker** becomes a
task-owned conversation, and a **hand** becomes an `ExecutionEnv`. ADR 0001 is
superseded, ADR 0002 stands.

---

## Why, in one paragraph

mir's "turn" is pi's **run** — the turns from an input to its final answer — and
mir has no model of a turn at all. Four defects follow from that and none of them
is a bug in a line of code: the fallback reply is a concatenation of every
assistant text delta in the run (`turn.captured`, append-only), the turn boundary
and the compaction/retry events the session already emits are dropped, there is no
per-run turn cap (only a five-minute wall clock), and steering is never used so a
person typing mid-run waits for the next one.

---

## The phases

| | Change | Deletes | Decision it needs |
|---|---|---|---|
| **0** | Make reality legible: `dist` matches `src`, and the write-path question is closed | — | none |
| **1** | A hand is an `ExecutionEnv`, with a typed command gate | `hands/tools.ts` (264) | none |
| **2** | The Router runs on a `Harness`: one Conversation per Thread, `mir.run`, tools as extensions, `afterRun` delivery, steering | ~250 from `router.ts` | none (ADR 0007 covers it) |
| **3** | Workers are task-owned conversations | `process-manager.ts` (271), `ipc.ts` (399), `worker-main.ts` (313), `worker.ts` (620) | ADR 0008 |
| **4** | The Router's inbox becomes `pi.inbox`; the trigger log stays | the `InboxItem[]` array, batching | ADR 0009 |

Phase 1 is worth doing whatever happens to 2–4: it deletes the most code per unit
of risk, and it proves the env seam before the harness depends on it.

---

## Phase 0 — make reality legible

Do this before any of the rest, because every later phase is guesswork otherwise.

- **`dist` is not `src`.** `bin/mir.js` prefers `dist/index.js`, several `src`
  files are newer, and `~/mirrir/anomalous/packages/brain/dist` is a stale,
  untracked older build of mir that is *not* what runs. Rebuild, and confirm the
  running brain is the tree being read.
- **The write path is closed.** A session on 2026-11-20 wrote through a hand
  eleven times, each returning `ok` with a byte count, and every read afterwards
  returned the old content. The hand was not at fault: the space folder is also a
  collab room's write-back target, a wedged document made `applyDiskEdit` throw
  an invariant (`block_merge`), and `transactRoom`'s `finally` ran the store
  anyway, rewriting the file from the Y.Doc. **Two writers own one directory.**
  That is an architectural collision to settle — documents and agent files share
  `files/` with no namespace between them — not a bug to route around.

---

## Phase 1 — a hand is an `ExecutionEnv`

**Status: landed.** `src/hands/env.ts` (`HandExecutionEnv`), `src/hands/gate.ts`
(`CommandGate`), two new hand ops (`readBinary`, `realpath`), `listDir` entries
carry `size`/`mtimeMs`, and `HandResult` carries a `code` so a caller maps a code
and never a sentence.

### What the built-in tools need

`ExecutionEnv` is 27 members; the hand protocol was 11 ops; the four built-in
coding tools need **nine**:

| built-in tool | env members |
|---|---|
| `bash` | `exec` |
| `read` | `openBinaryReader` (+ `scanLines`) |
| `write` | `writeFile` |
| `edit` | `fileInfo`, `readTextFile`, `writeFile` |
| shared | `absolutePath`, `canonicalPath`, `joinPath`, `exists` |

### The mapping

| env member | hand op | |
|---|---|---|
| `exec(argv)` | `exec` | real. A **string** is refused: a hand runs argv, never a shell |
| `readTextFile` | `readFile` | real |
| `writeFile(text)` | `writeFile` | real. Bytes are refused: the hand writes text |
| `fileInfo` / `exists` | `stat` | real |
| `canonicalPath` | `realpath` | **new op** — `edit` serialises on it |
| `openBinaryReader` / `readBinaryFile` | `readBinary` | **new op** |
| `listDir` / `openDirReader` | `listDir` | real; paged here from one listing |
| `absolutePath` / `joinPath` | — | local `node:path` over the hand's root |
| `appendFile`, `truncateFile`, `renameFile`, `createDir`, `remove`, `createTempDir`, `createTempFile`, `watch` | — | `not_supported`. Read-then-write is not an append; a text truncation corrupts a multi-byte character; a hand holds no watcher |

### What must not move to the brain

The adapter is transport. It translates a hand's ops and codes onto the env's
shapes and refuses what it cannot represent. It does **not** re-implement policy.
Roots, the executable allowlist, the sandbox, the network policy, deadlines,
output caps and redaction stay enforced on the hand, because a policy the brain
can widen is not a policy.

### Where custom validation goes

Three layers, three jobs — this is the part that will grow:

1. **The hand** — `validateExec`, roots, sandbox. The boundary. Never brain-side.
2. **`CommandGate`** — the seam for rules about *this task* rather than this
   machine: `denyExecutables`, `denyArguments`, and whatever a deployment adds.
   It can only narrow. Today it refuses; the next step is parking a call for a
   person's approval, which needs pi-durable's `beforeTool` hook (Phase 2).
3. **The adapter** — refuses only what it cannot map faithfully.

---

## Phase 2 — the Router on a `Harness`

**Status: landed.** One conversation per Thread, a submission per input, the answer as one
entry, and the run's etiquette as committed state.

**Steering.** A trigger for the conversation a run is working on is submitted with
`whenBusy: "steer", whenIdle: "reject"` — the second half is what makes it a question
("join the run, or tell me there isn't one") rather than a second run, because a steer on an
idle conversation starts one. A trigger for another conversation still queues.

**The one-reply rule.** `RunDoc` (`mir.run`) holds what a run has said and done, and
`run-tools.ts` guards `respond_*` and `dispatch_task` with it: `before` refuses, `after`
records. The document is keyed by `pi.live.run.inputs`, not `run.taskId` — a run hands over to
a new *generation* every turn, so the task id changes mid-run and would make the rule reset
after each turn. `inputs` is placed once and moves with the handover, which is the run's
identity. A new run therefore reads the old document as fresh without anything resetting it.

The rule has one home now. Two Router-level tests asserted it from the outside; they were
removed, and it is tested through the real Harness in `run.test.ts`, both branches.

**Still open, and deliberately so:** the Router's in-memory `turn.stoppedThreads` overlaps the
document's `stopped` on the dispatch path. The in-memory one also drives retry and the fallback,
so removing it is a change to failure handling rather than to the run's etiquette.

**The tool surface was adapted, not rewritten.** `run-tools.ts` translates a
pi-coding-agent `ToolDefinition` into a durable `ToolRegistration`, so every tool kept its name,
description and schema. Two fields have no counterpart and are **dropped**: `promptSnippet` and
`promptGuidelines`. Nothing is functionally lost today — the instruction they carried ("always
reply through `respond_<channel>`, never as plain text") is already in the Router's instructions
block — but a tool that puts a rule *only* in `promptGuidelines` will have that rule silently
ignored. If that becomes load-bearing, the rule belongs in a `section()`, which is pi-durable's
home for prompt text.

---

## Phase 3 — Workers as background anchor tasks

**Landed.** ADR 0008 decides the shape; this is what it looks like now.

`dispatch_task` commits a **background** task in the Router's conversation
(`ownership: { kind: "conversation" }, background: true`, the only ownership that
may be background). That anchor owns the Worker's conversation and drives its one
run:

1. **`prepare`** — create the child conversation with `ownership: { kind: "task",
   taskId: anchor }`, its agent (model, tools, instructions, `cwd`) and its
   `mir.hand` and `mir.task` documents. The child id goes in the checkpoint.
2. **`run`** — one submission carrying the brief (`src/task-message.ts`), one
   `wait`. `requestId` makes a rerun answer once.
3. The anchor's outcome carries the child's id; the Router reads the words from
   the child's transcript, so there is one copy and one owner.

A Worker's control tools (`release_event`, `unsubscribe_thread`, `message`,
`stop_task`, `dispatch_task`) resolve which task they are from the conversation's
`mir.task` and call the Router through `WorkerControls`. There is no protocol
because there is one process.

`src/hand-tools.ts` adds `exec`, argv only: the library's `bash` takes a shell
string and a hand refuses those, so a hand needs one tool the library lacks.

**Deleted:** `process-manager.ts`, `ipc.ts`, `worker-main.ts`, `worker.ts`, and
`test/worker.test.ts` — 1,814 lines. pm2 starts one app.

**Lost, deliberately and recorded:** a Worker has no heartbeat and no hello
(`pi.live` is the liveness record, and a task that stopped moving is what the
Watchdog looks for); its narration is one entry, not a delta stream, so the
coalescing and the streamed-answer dedupe went with it; and **MCP and codemode are
not offered to a Worker** until the daemon owns the connections — `connected-services`
is deleted rather than left naming tools that do not exist, and `CONTEXT.md` says
so. Restoring them is the first thing phase 3.5 should do.

## Phase 4 — the Router's inbox becomes `pi.inbox`

ADR 0009 decides it, and the decisions are taken rather than open:

- **The trigger log stays.** It is the durable account of every inbound Event, including the ones
  that were ignored, and `docs/trace.md` reads it. A placed submission is consumed by the run that
  answers it, so it cannot be that account.
- **`pi.inbox` is the queue.** A Trigger that has passed both filters is admitted as a submission;
  the Router's `InboxItem[]` array, `scheduleDrain`, `drainTimer`, `draining` and `maxBatchSize`
  are deleted.
- **Filters stay ahead of admission.** Transport verification, dedupe, the programmatic filter and
  the semantic judge all run before a submission exists, so a rejection costs one row in the log
  and no commit to a conversation.
- **Retention is accepted and made visible.** Nothing can prune `runs.sqlite` — the library has no
  delete path and `contextRetentionMs` / `documentRetentionMs` are memory, not storage. Growth is
  documented, `mir_runs_db_bytes` is emitted hourly, and file rotation is the named escape hatch.

**Remaining:** the Router's inbox, which is entangled with phase 3 — a Worker's conclusion is
already a follow-up submission once the anchor lands, so the array has no items left to carry
except triggers and the system notices (`worker-exit`, `recovery`, `signal`) that are not inputs.

---

## Deployment facts Phase 1 must not lose

The stack in `~/mirrir/anomalous` manages hands in exactly one place:
`apps/host/src/mir/space-hand-processes.ts`, one hand per **space**, spawned as a
child of the host process. Not the CLI, not systemd, not a Dockerfile.

```
mir endpoint --hub 127.0.0.1:4700 --id space:<id> --name <space name>
             --token <minted by the brain> --root <spaces>/<id>/files
             --fs rw --allow git,ls,cat,head,tail,wc,find,rg,grep --sandbox confined
```

- Capabilities: `{exec:true, shell:false, fs:"rw", git:true}`. Network denied.
- Ops actually used, from the live `work_items`: `exec` 25, `readFile` 12,
  `writeFile` 11, `listDir` 3. **Nothing else** — no `shell`, no `editFile`, no
  `git` op, no background jobs.
- A chat is pinned to its space's hand, and a dispatch with no `endpoint`
  inherits the pin.
- Roots reach the model out-of-band through an **in-memory** map on the brain, so
  a brain restart loses them.

Known defects in that deployment, none of them Phase 1's to fix but all of them
relevant to it:

1. **Two writers to one directory** — see Phase 0. This is the one that matters.
2. `spacesRegistered` never resets across a brain restart, so space hands are
   permanently lost until the *host* restarts. Durable runs mean more restarts.
3. No supervisor for endpoint processes: `child.on("exit")` only logs.
4. `denyReadPaths: []` overrides `DEFAULT_DENY_READ`. Harmless under `confined`,
   which confines reads to roots; a live hole the day a hand switches to `srt`.
5. The token travels in argv, so it is visible in `ps`.

---

## Before each phase

- `npm run check` and `npm test` clean; `npx tsc --noEmit --noUnusedLocals
  --noUnusedParameters` clean on what changed.
- No rule now lives in two places, and every tool a skill names exists for the
  role that reads it.
- If behaviour `CONTEXT.md` describes changed, `CONTEXT.md` changed with it.
- Run the `verifier` role on the diff rather than grading it yourself.
