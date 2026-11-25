# AGENTS.md

`mir` is a super-agent runtime: one Router that talks to people and dispatches
Workers, each Worker a context-isolated process with the tools its capabilities
grant, execution happening on a **hand** rather than in this process.

This codebase is unusual in one way that changes how you work on it: **the
instructions an agent runs on are source files here.** A prompt, an invariant, a
skill or a tool description is not documentation about the system — it is the
system's behaviour, in production, on every turn. Treat editing them as editing
code that ships.

---

## Canon: what to trust

Canon is a source of truth about the system as it is today. Not-canon is intent,
history or background. The mistake to avoid is reading not-canon as canon.

| Artifact | Authority |
|---|---|
| `AGENTS.md`, `.agents/` | canon — how to work here |
| `CONTEXT.md` | canon — the domain model. The glossary for every term the code uses |
| `docs/hands.md`, `docs/trace.md` | canon — how the hands layer works, how to read a chat's log |
| `docs/adr/` | **intent at a moment.** Authoritative for *why*, not for *what is* |
| `src/**` headers, comments, types | canon — the contract of that module |
| `skills/` | canon **and product** — see below |
| `docs/ergonomics.md`, `docs/superagent.md` | **not canon.** Background reasoning from elsewhere |

Three rules that follow:

- **If `CONTEXT.md` and the code disagree, one of them is wrong.** Fix one of them
  in the same change. Do not leave the contradiction and do not "note" it.
- **An ADR records a decision, not the current state.** If an ADR describes
  behaviour the code no longer has, the code is right and the ADR needs a
  superseding ADR — never an edit that makes history read like the present.
- **Never edit `docs/ergonomics.md` or `docs/superagent.md` to match the code.**
  They are other people's articles. They are allowed to disagree with this repo.

## Two kinds of skill — do not confuse them

- **`skills/`** is the *superagent's* instruction set. The brain loads it at
  runtime through `src/skills.ts` and puts it in the Router's and Workers' system
  prompts. Editing it changes what the product does. It is not for you.
- **`.agents/skills/`** is *your* instruction set — procedures for working on this
  repo. Load one with the `read` tool when the task matches its description.

Nothing in `skills/` is advice to you. Nothing in `.agents/` is loaded by the
brain.

### Layout

```
.agents/
  skills/     your procedures — read one with the `read` tool when it applies
  roles/      subagent definitions: verifier, standards-enforcer
.pi/agents -> ../.agents/roles
```

`.agents/skills/` is discovered by the harness natively. `.agents/roles/` is not:
the subagent tool only looks in `.pi/agents`, so that path is a symlink to the
roles directory. Add a role to `.agents/roles/` and it is visible; there is no
second copy to keep in step.

| Skill | Load it when |
|---|---|
| `architecture` | the change crosses modules, or its right home is not obvious |
| `agent-surface` | you touch a prompt, an invariant, `skills/`, or a tool description |
| `testing` | you add or repair a test, or need to prove a change is covered |

| Role | Use it for |
|---|---|
| `verifier` | running check + tests on a diff and reporting evidence |
| `standards-enforcer` | auditing a diff against the rules in this file |

---

## Verify

```
pnpm run check                  # tsc --noEmit, ~7s. Run it before you claim anything
pnpm test                       # 318 tests, ~13s. Filter with --test-name-pattern
MIR_SANDBOX_TESTS=1 pnpm test   # the sandbox suite; needs a real seatbelt/bwrap
pnpm run smoke:hands            # end-to-end over a socket; needs no provider key
pnpm run smoke:brain            # one real model turn; needs OPENROUTER_API_KEY
```

- A change is not done until `check` is clean and the tests that cover it pass.
  Say which ones you ran.
- Tests are `node:test` with `node:assert/strict`, one file per module under
  `test/`, helpers in `test/helpers/` (`FakeSpawner`, `RecordingChannel`,
  `scriptedFactory` for a session with no provider). Never call a real model.
- `pnpm test` writes ~200 JSON log lines to stderr. That is telemetry, not a
  failure. Set `MIR_LOG_LEVEL=error` when you need to read a failing run.
- There is no linter and no formatter. `check` is the only mechanical gate, so the
  conventions below are yours to hold.
- Install with `pnpm install --frozen-lockfile`. If it reports an ignored build,
  that package belongs in `allowBuilds` in `pnpm-workspace.yaml` — do not work
  around it with `--ignore-scripts`.

## Conventions

- **Tabs.** One statement per line, early return over nesting.
- **A comment says why, in one line.** Not what the next line does, not a story.
  No section banners (`// ----- foo -----`), no narrative headers.
- **A module's header comment is its contract.** Change the module, change the
  header, in the same edit.
- **No dead code.** `npx tsc --noEmit --noUnusedLocals --noUnusedParameters`
  reports what `check` does not; run it on files you touched. A dead function
  with a confident comment is worse than no function: it reads as canon and is
  not.
- **`any` is not allowed at a seam you add.** `modelRuntime: any` appears in five
  places as existing debt, not as a pattern to copy.
- **At a seam, failure is a value** (`{ ok: false, error }`, or a tool result with
  `isError`), because a model has to read it and continue. Inside a layer,
  throw.
- **One name per concept.** `CONTEXT.md` holds the vocabulary; the code holds
  both `hand` and `endpoint` for one thing today, which is a bug, not a licence.
- **Resilient references.** In prose, name a thing by what it does
  ("the hand policy module"), not by its path — paths move.
- **No new dependency** without a line in the change saying why the platform
  cannot do it. A package you import must be declared: pnpm's layout does not
  hoist a transitive dependency into reach, so an undeclared import fails here
  even when it resolved under npm.
- **pnpm only.** `pnpm-lock.yaml` is the lockfile and `package.json` pins the
  manager. Do not run `npm install`, and do not commit a `package-lock.json`.
  `pnpm run <script>` is the interface. A dependency whose postinstall builds a
  native binary must be named in `pnpm-workspace.yaml` under `allowBuilds`, or
  pnpm refuses to install at all.

## The agent surface

This is the part of the codebase that is instructions. Change it deliberately.

| Surface | Where |
|---|---|
| Router preamble + invariants | `ROUTER_PROMPT`, `ROUTER_INVARIANTS` in `src/router.ts` |
| Worker preamble + invariants | `WORKER_PROMPT`, `WORKER_INVARIANTS` in `src/worker.ts` |
| The brain's skills | `skills/<name>/SKILL.md` + `SKILL_NAMES` in `src/skills.ts` |
| What a model sees of a tool | `name` / `label` / `description` in `defineTool` |
| Which tools a role has | `RouterLayer.buildTools()`, `worker-main`'s tool assembly |
| The lists the skills are held to | `ROUTER_TOOL_NAMES` in `src/router.ts`, `WORKER_TOOL_NAMES` in `src/worker.ts` |
| Which skills a role reads | `ROLE_SKILLS` in `src/skills.ts` |
| What a Worker is told | `src/task-message.ts` — the one function that renders a brief |

Rules, each of which exists because it was broken once:

1. **A rule has exactly one home.** If it is in an invariant it is not in a skill;
   if it is in a skill it is not in the turn's instructions block. Two copies
   drift, and the model reads both.
2. **A skill may only name tools the role that reads it actually has.** Check the
   tool list in code, not the skill's own prose.
3. **The skill catalogue is per-role.** A Worker must never be handed the
   Router's playbook — `dispatch` tells its reader "you do not do work", which is
   false for the thing that does the work.
4. **A tool description says when to call it, what a refusal means, and what to do
   next.** It does not describe the implementation.
5. **Adding a skill is four edits:** the folder, `SKILL_NAMES`, the role that
   reads it in `ROLE_SKILLS`, and a test. A skill nobody lists is a file nobody
   reads; a skill no role reads is a file that never loads.
6. **Do not restate `CONTEXT.md` in a prompt.** The glossary is for you; the
   prompt is for the model, and it earns its tokens or it goes.

## Where a change goes

Start from `CONTEXT.md` for the word, then this table for the file.

- **A reply, a dispatch, a turn, batching, recovery** → the Router layer.
- **One task's execution, its tools, its follow-up events** → the Worker runtime
  and the worker entry.
- **Anything on disk, a command, git** → the hands layer, never the brain. Read
  `docs/hands.md` first; it is the only place the dial-out topology is explained.
- **A channel, a reply tool, a reply norm** → `channels/`. A new channel is a
  `Channel` implementation plus its registration, nothing else.
- **Durable state, a new table, a migration** → the store, and the migration must
  survive an existing database.
- **Context that must survive a compaction** → the context manager (spill and
  recall), not the prompt.
- **Process topology, spawning, killing** → the process manager (ADR 0001).
- **A page a person reads** → the dashboard; a view a client renders → the MCP
  app.
- **Why the design is this way** → read the ADR before you change it, and write a
  new one if you are changing the decision.

## Before you finish

1. `pnpm run check`, and the tests that cover what you touched.
2. `npx tsc --noEmit --noUnusedLocals --noUnusedParameters` on what you touched.
3. If you changed the agent surface: no rule now lives in two places, and every
   tool a skill names exists for the role that reads it.
4. If you changed behaviour `CONTEXT.md` describes: update `CONTEXT.md`.
5. Run the `verifier` role (`.agents/roles/verifier.md`) on the diff rather than
   grading your own work.

## Do not

- Do not add an `AGENTS.md` deeper in the tree unless the knowledge is true of
  that folder and false of its parent. Nesting is for genuine locality.
- Do not "clean up" a prompt, a skill or a tool description as a side effect of an
  unrelated change.
- Do not commit a secret, a `.env` file, or a token. `.gitignore` covers them by
  shape.
- Do not run the daemon against a real provider to test a code path; there is a
  scripted session for that.
