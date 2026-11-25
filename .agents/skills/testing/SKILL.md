---
name: testing
description: Write or repair a test in this repo — node:test, the helpers that stand in for a provider, pm2 and a channel, and what an assertion here is supposed to prove. Use when adding a test, fixing a failing one, or before claiming a change is covered.
metadata:
  owner: atlas
---

```
pnpm test                                            # all 318, ~13s
node --import tsx --test test/router.test.ts         # one file
node --import tsx --test test/router.test.ts --test-name-pattern "batching"
MIR_SANDBOX_TESTS=1 node --import tsx --test test/hands-sandbox.test.ts
```

`--test-concurrency=6` is already in the script; do not raise it. Tests share
`node:sqlite` and the temp dir, not state.

## Shape

`node:test` + `node:assert/strict`, one file per module under `test/`. A test's
name is a sentence about behaviour — `"events: the trigger log is idempotent by
event id"` — not the name of the function under test.

```ts
test("batching: a steady stream cannot starve the Router", async () => {
	const h = await makeRouter({ batchWindowMs: 5 });
	// ... drive it through a seam
	assert.equal(h.sessions.length, 1, "one turn, not one per event");
	await h.cleanup();
});
```

Temp dirs are made with `tmpDir()` and removed with `rmDir(dir)` **at the end of
the test**, not in `afterEach`. A leaked directory is a leaked SQLite file.

## Use the seam, never the real thing

| You need | Use | From |
|---|---|---|
| a spawned worker | `FakeSpawner` (records `spawned`, `killed`) | `test/helpers/fakes.ts` |
| a channel + its reply tool | `RecordingChannel` | same |
| a trigger / an event | `makeTrigger`, `makeEvent` | same |
| a model turn | `scriptedFactory({ script })` → `sessions[i].prompts`, `.calls` | `test/helpers/scripted-session.ts` |
| a hand | `InProcessHand` | `test/helpers/in-process-hand.ts` |
| to wait for an async settle | `waitFor(predicate)`, `tick(ms)` | `fakes.ts` |

Never a real provider, never a real pm2, never a real network. If a test needs
one, the seam is missing — add the seam.

`scriptedFactory` is how you assert what the layer *said*: `sessions[0].prompts`
holds the rendered prompt, `.calls` the tool calls it made with their results, and
`.resourceLoader` the loader the system prompt came from. That is how you test a
prompt change without a model.

## What an assertion here has to prove

- **The behaviour, not the shape.** `assert.equal(store.insertEvent(e), false,
  "a re-delivered event must be deduped")` — the message says what breaks.
- **A refusal is a result.** A hand denial, a capability refusal, an unknown tool:
  assert the text the model would read, and assert `isError`/`ok === false`. A
  refusal that throws is a bug, and a test that expects a throw cements it.
- **A durability claim is tested by reopening.** Close the store, open it again,
  assert. "Survives a restart" is the most common claim in this codebase and the
  easiest to fake.
- **An ordering claim is tested with an order.** If the code promises one turn at
  a time or events in arrival order, drive it out of order.
- **No sleeps for correctness.** `waitFor` on a condition, or `tick` on a fake
  timer. A `setTimeout(…, 500)` that makes a test pass is a test that fails on a
  loaded machine.

## A failing test

1. Read the failure's assertion message — they are written to be the diagnosis.
2. Run the single file, then the single name. `pnpm test` interleaves ~200 JSON
   log lines on stderr; `MIR_LOG_LEVEL=error` removes them.
3. A test that fails only in the full run is a shared-state leak: a temp dir not
   removed, a module-level singleton (`secrets`, `metrics`, `log`), or a timer
   left running.
4. Fix the code or fix the test — never weaken the assertion to make it pass. If
   the assertion was wrong, say in the message what the real behaviour is.

## Do not

- Do not add a test that asserts a prompt snapshot. It passes when the
  instruction is wrong.
- Do not mock `node:sqlite`, the filesystem, or `AbortSignal` — use a temp dir and
  a real one.
- Do not skip a test to get a green run. `MIR_SANDBOX_TESTS` is the only gate, and
  it exists because the sandbox needs a kernel feature, not because the test is
  inconvenient.
