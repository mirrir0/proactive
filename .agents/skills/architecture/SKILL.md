---
name: architecture
description: The runtime's shape — processes, the path one event takes, which module owns which state, and the invariants that are easy to break. Use when a change crosses more than one module, when the right home for a change is not obvious, or when you are about to touch the Router, a Worker, the hands layer or the store.
metadata:
  owner: atlas
---

Read `CONTEXT.md` first for the vocabulary. This is the wiring, not the words.

## Three programs, one repository

| Program | Process | Holds | Does not |
|---|---|---|---|
| `mir serve` / `daemon` | `mir-daemon`, pm2 | Router, Watchdog, channel listeners, control server, hands hub, dashboard, client API, MCP app | run a task, touch a filesystem |
| worker entry | `mir-worker-<taskId>`, pm2, one per task | one model session and the tools its capabilities grant | talk to a person |
| `mir endpoint` | wherever the files are | nothing durable | dial in, hold state, decide policy for the hub |

A worker is spawned from a **0600 spec file** whose path is the only thing in the
environment (`MIR_WORKER_SPEC_PATH`). Never put a task's context in an env var —
`ps eww` would publish it.

## One event

```
channel → ChannelEvent → `events` row (idempotent by id)
        → TriggerSystem: programmatic filter (trigger.ts), then semantic judge (policy.ts)
        → Trigger → RouterLayer.submitTrigger → inbox → batch → ONE turn
        → reply via `respond_<channel>`  and/or  dispatch_task
```

- A **subscribed thread skips both filters and the Router**: a follow-up goes
  straight to every subscribed worker. `release` and `unsubscribe` hand control
  back. If you are adding a routing decision, decide whether it belongs to
  `thread.ts` (a subscriber exists) or the Router (nobody owns it).
- The Router is serialized by construction. Batching is a consequence of that,
  not a debounce — do not "fix" it with a timer reset.
- A **conclusion in a chat** is delivered directly and closes the turn. No model
  turn follows it, because the worker's words are already the answer.

## Which module owns which state

| State | Owner | Note |
|---|---|---|
| Durable everything | `store.ts` — one SQLite in WAL | the source of truth (ADR 0002) |
| Thread entries | `threadlog.ts` | append-only, per-thread `seq`, so a client asks for what it missed |
| Subscriptions | `thread.ts` | durable, so a restart still routes to the owner |
| What the Router remembers | `journal.ts` | a git repo, **rewritten not appended**, hard char cap |
| Work in flight / planned | scratchpad rows in `store.ts` | the Router's own, not derived from tasks |
| Spilled context + recall chain | `context.ts` | survives a restart; that is the point |
| Router/worker maps | `router.ts` | caches. If they disagree with the store, the store wins |

Three memory tiers exist because a model's context is not a record and a log is
not readable in bulk. Do not collapse them: putting the log in the prompt is what
the journal is for, and putting the journal in the database is what the log is
for.

## The seams (this is where you add a fake, not a branch)

`WorkerSpawner` (process manager), `Channel`, `SessionFactory` (session),
`SemanticJudge` (policy), `McpServers`, `EndpointConnection` (hands). Every one is
an interface with a test double already in `test/helpers/`. A test that reaches
past a seam for a real provider or a real pm2 is a bug in the seam, not a
shortcut in the test.

## Hands

The brain asks; a hand acts. `hub.ts` routes and knows no transports;
`server.ts` runs two listeners (endpoints dial **out** over TCP/TLS; workers reach
the hub on a local socket, 0600); `policy.ts` decides (roots, argv allowlist,
timeouts, env allowlist, sandbox); `executor.ts` performs, and is shared by the
endpoint daemon and the daemon's own local hand; `sandbox.ts` provides `srt` or
`confined`. Read `docs/hands.md` before changing any of it — the dial-out topology
is the whole design.

A denial is a **result the model reads**, not an exception across the wire. Output
is capped and redacted before it can enter context.

## Invariants that are easy to break

1. The Router never executes work and never writes raw assistant text. It replies
   by calling `respond_<channel>`.
2. A Worker never addresses a person; it reports a conclusion to the Router.
3. With a hand configured, the brain has no filesystem. A path in a prompt must
   come from the task or from `list_hands`.
4. At a seam, failure is a value (`{ ok: false, error }` / `isError`). Inside a
   layer, throw.
5. `stdout` belongs to the terminal channel. Every log line goes to `stderr`.
6. A security-relevant setting is logged at startup, so an unsafe deployment is
   never silent.
7. Configuration is the environment: `types.ts` declares it, `daemon.ts` maps it,
   and every value has a variable. Add one in all three places or not at all.

## Before you move a module

The header comment is the module's contract. If your change makes the header
false, the header changes in the same edit — and if the change makes a layer
larger than its header can describe, that is the signal to split it rather than
to write a longer header.
