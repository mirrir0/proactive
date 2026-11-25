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
| **3** | Workers are task-owned conversations | `process-manager.ts` (271), `ipc.ts` (399), pm2 | ADR 0007 |
| **4** | The trigger log becomes submissions | `events` table, boot replay | revisits ADR 0002 |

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

**Status: landed**, except for two things this phase did not need to finish:

- **Steering** is plumbed (`RunLayer.run` submits `whenBusy: "steer"` when a run is
  live) but the Router never reaches it, because it drains its inbox one run at a
  time and awaits each. Wiring it means handing a mid-run trigger to the run layer
  instead of the queue.
- **`mir.run` as a document.** The rule is now a tested predicate (`run-rules.ts`)
  rather than a closure, but it is still held in memory. Making it a conversation
  document needs the reply tool to commit it, which is the same edit as steering.

The section below describes the phase as planned; the code is where it landed.

| today | after |
|---|---|
| `sessions: Map<threadId, AgentSession>`, `SESSION_LIMIT` 8, eviction, a `.json` per key | one Conversation per Thread; storage persists, `contextRetentionMs` bounds memory |
| `TurnState` (10 fields) | `pi.live.run` — `taskId`, `inputs`, `turns`, `first`, `afterRun` |
| `inbox` + `scheduleDrain` + `batchWindowMs` + `maxBatchSize` | submissions with `whenBusy`/`whenIdle`; `steeringMode`/`followUpMode` |
| `runTurn` → `prompt(composed)` → `settleSession` | the `pi.generation` task |
| `ensureReply` | an `afterRun` hook reading `RunSummary.last` — **one** entry, so the stitched non-answer cannot recur |
| `promptWithTimeout` | `settings.stream.timeoutMs` + `agent.maxTurns` |
| thread status written from six places | derived: `pi.live.run` present or absent |
| `conversationBlock`, `CONVERSATION_*`, `originOf` | deleted — the transcript is the conversation |
| `markThreadRunning`, `settleThreadStatus`, `nameChatIfPlaceholder` | `afterRun` / `afterTool` hooks |

The one-reply-per-run rule becomes a conversation document written in the same
commit as the reply it refuses, so a refusal survives a restart and a UI can show
it:

```ts
const RunDoc = defineDoc<{ replied: boolean; dispatched: string[]; stopped: boolean }>({
  kind: "mir.run", version: 1, scope: "conversation", history: "latest", fork: "initial",
  initial: () => ({ replied: false, dispatched: [], stopped: false }),
  checkpointWhen: () => false,
});
```

Steering is one argument, not a concept:

```ts
// a person's message, run in flight → joins it
await conversation.submit({ type: "input", content: text, whenBusy: "steer" }, ctx);
// a worker's conclusion → waits for the run to end
await conversation.submit({ type: "input", content: text }, ctx); // followUp, the default
```

**Watch for:** the tool surface is rewritten against pi-durable's `defineTool`,
which is not pi-coding-agent's. `promptSnippet` and `promptGuidelines` become
`section()`s, so `ROUTER_PROMPT`, `ROUTER_INVARIANTS` and every `respond_*`
description are an agent-surface change and must be reviewed as one.

---

## Phase 3 — Workers as task-owned conversations

`api.createConversation({ ownership: { kind: "task", taskId: api.taskId } })`
plus `api.conversation(id)` is the documented subagent pattern. Aborting the call
aborts the child; a crash resumes it; the parent is idle only once the child is.

This is where ADR 0001 is actually reversed, and where the loss is real: no
process boundary, so no `pm2 ls` and no `ps`. The replacement is
`harness.watchTaskGraph()` and `pi.live`, which the dashboard already wants.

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
