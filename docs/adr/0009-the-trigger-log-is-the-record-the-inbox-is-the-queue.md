# 0009 — The trigger log is the record, the inbox is the queue

## Status
Accepted (2026-11-24). Amends ADR 0002; does not supersede it. ADR 0002's
decision — one SQLite database, an idempotent trigger log, state that outlives a
restart — stands. What changes is which structure owns *queueing*.

## Context

ADR 0007 moved the Router onto a durable Harness and left one question open: the
trigger log. `docs/durable-migration.md` listed it as not designed, with three
decisions outstanding.

The temptation was to read Phase 4 as "delete the `events` table and let the
inbox be the queue", because a submission carries the same three properties the
log was built for: admission is idempotent on `requestId`, a queued submission is
committed in `pi.inbox` rather than in memory, and settlement is a record.

Three facts argue against it.

**A placed submission is consumed.** It is answered and gone. The log's job is
the opposite: to be the durable account of *every* inbound Event, including the
ones that were filtered, ignored, or failed — which is what `docs/trace.md` reads
a chat out of.

**A submission is admitted into a conversation, which is after the filter.** The
programmatic filter and the semantic judge both run before the Router sees
anything. Admitting first and withdrawing a rejection would make the judge's
verdict a commit in the conversation it was deciding about, and would give a
rejected event a transcript entry it never earned.

**`pending` is load-bearing.** `pruneEvents` exempts it, and it is the set
replayed at boot. A queue that only exists while something is waiting cannot say
what it never got to.

## Decision

**The two structures have different jobs, and both stay.**

- **The trigger log (`events`) is the record.** Every inbound Event is written
  before it is processed, `id` is the primary key so re-delivery is idempotent,
  events left `pending` by a crash are replayed at boot, and terminal events are
  pruned by `eventRetentionMs`. Unchanged from ADR 0002.
- **`pi.inbox` is the queue.** A Trigger that has passed both filters is admitted
  as a submission; while a run works it waits in the committed inbox, and it is
  placed at a boundary. The Router's in-memory `InboxItem[]` array is deleted.
- **Filters stay ahead of admission.** Transport verification, dedupe, the
  programmatic filter and the semantic judge all run before a submission exists.
  A rejected event costs one row in the log and no commit to a conversation.
- **Retention is accepted, and made visible.** The Harness's own database
  (`runs.sqlite`) is pruned by nothing, and the library exposes no delete path —
  no `deleteConversation`, `deleteTask`, `deleteEntry`, and no table delete.
  `contextRetentionMs` and `documentRetentionMs` are *memory* retention. So the
  only lever over `runs.sqlite` is the file, and rotating it would destroy the
  durable transcript ADR 0007 exists to provide. Growth is accepted and stated,
  and a size gauge is emitted from the hourly housekeeping pass so the decision
  can be revisited on evidence. File rotation stays the named escape hatch if the
  gauge ever says so.

## Alternatives considered

- **Submissions replace the log.** One structure instead of two, and `trace`
  loses the account of what arrived and was ignored — the question it exists to
  answer.
- **Admit first, filter after.** One intake path, at the cost of a commit per
  rejection and a judge whose verdict appears in the transcript of the
  conversation it was judging.
- **Keep only the rejects in the log.** Two shapes for one thing, and `trace` has
  to join them.
- **Rotate `runs.sqlite` on a schedule.** Bounds the file and throws away the
  transcripts, which is the property the migration was for.

## Consequences

- `RouterLayer` loses `inbox`, `scheduleDrain`, `drainTimer`, `draining`,
  `push`, `drain` and `maxBatchSize`; a Trigger is submitted, and the run that
  answers it is the library's.
- `SuperAgent.submitEvent` keeps writing the log, and its terminal status
  (`routed` / `ignored` / `delivered` / `failed`) still describes what became of
  the Event.
- `docs/trace.md` keeps reading `events`; it gains nothing and loses nothing.
- `runs.sqlite` grows without bound by design. `mir_runs_db_bytes` is emitted
  hourly, and `docs/durable-migration.md` states the limitation and the escape
  hatch.
- A Trigger is no longer in two places at once: the log row is the record and the
  submission is the queue entry, related by the event id carried in the
  submission's content.
