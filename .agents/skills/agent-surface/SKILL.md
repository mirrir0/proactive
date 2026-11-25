---
name: agent-surface
description: Change a prompt, an invariant, a skill in skills/, a tool name or a tool description — the part of this codebase that is instructions a model runs on. Use whenever the change alters what a model is told or what tools it can see, and before claiming such a change is finished.
metadata:
  owner: atlas
---

The prompts, the invariants, the `skills/` folder and every `defineTool`
description are **product behaviour**, not documentation. They ship on every turn.
A wrong sentence here is a wrong action in production, and no test catches it
unless you write one.

## First, work out which role reads it

| Role | Preamble | Invariants | Skills | Tools |
|---|---|---|---|---|
| Router | `ROUTER_PROMPT` | `ROUTER_INVARIANTS` | `skillCatalogue()` | `RouterLayer.buildTools()` |
| Worker | `WORKER_PROMPT` | `WORKER_INVARIANTS` | `skillCatalogue()` | assembled in the worker entry |
| Watchdog | its own | — | — | `Watchdog.buildTools()` |

**`skillCatalogue()` takes no argument today, so every role gets every skill.**
That is the bug behind most of the wrong instructions in this repo: a Worker is
handed `dispatch`, which opens "You do not do work. A Worker does." If you touch
the catalogue, make it per-role and fix the call sites — do not add a seventh
skill to the pile.

## Check the tool exists before you name it

A skill that names a tool its reader does not have produces a failed call and a
wasted turn. Verify against the code, not against the skill's own prose:

```
grep -n 'name: "' src/router.ts src/worker.ts src/hands/tools.ts src/watchdog.ts
```

`dispatch` currently tells the Router to `message` a running worker. The Router
has no such tool; the Worker does. That is the shape of the mistake.

## The rules

1. **One home per rule.** In an invariant ⇒ not in a skill ⇒ not in the turn's
   instructions block. `router.ts`'s own comment says "The skill is the only copy:
   a rule stated twice drifts" — and the machinery paragraph is currently in both.
   When you find a duplicate, delete one; do not reconcile the wording.
2. **No rule may contradict another.** Read the whole surface you are editing,
   top to bottom, before and after. A file that says "never say X" on line 31 and
   "say X" on line 54 teaches the model that the instructions are noise.
3. **A rule earns its place or it goes.** An invariant is in the system prompt on
   every turn of every session; a skill is loaded on demand. Prose that only
   describes the system belongs in `CONTEXT.md`, which the model never sees.
4. **An invariant is a prohibition or a necessity, in the second person.** It says
   what must never happen and what to do instead. It does not explain the design.
5. **A tool description says three things:** when to call it, what a refusal means,
   and what to do next. It does not describe the implementation, and it does not
   repeat the parameter schema.
6. **Name a tool by what it does, in the model's vocabulary.** A tool called
   `dispatch_task` whose parameter is `endpoint` while the tool that lists them is
   `list_hands` costs the model a guess per call. If you are renaming, rename the
   whole surface in one change.
7. **A refusal is written for the model to act on.** "no such hand — here are the
   hands, or omit `endpoint`" is a refusal; `EPERM` is not.

## Adding a skill to `skills/` (the brain's set)

Three edits, or it does not exist:

1. `skills/<name>/SKILL.md` — frontmatter `name` + `description`, then the body.
2. `SKILL_NAMES` in `src/skills.ts` — the allow-list is the authority, not the
   folder.
3. `test/skills.test.ts` — it holds the folder and the list to each other.

The `description` is the routing text: it says *what the skill does and when it
applies*, in the words of a situation, not a topic. "How to end a task — the
answer, or the return value to a parent. Use before you stop working" routes.
"Conclusion handling" does not.

## Tests worth writing for a change here

These are cheap and they would have caught every drift already in the tree:

- every tool name mentioned in a skill exists in the tool list of the role that
  reads that skill
- no sentence (or paragraph) appears in both an invariant array and a skill body
- every name in `SKILL_NAMES` has a folder, and every folder is listed
- the catalogue a role receives is the one that role is meant to get

Assert on the strings, not on a snapshot of the prompt — a snapshot test passes
when the instruction is wrong, which is the only failure mode that matters here.

## Do not

- Do not edit `skills/` to fix a failing test elsewhere. It changes production.
- Do not restate `CONTEXT.md` in a prompt. The model does not need the glossary.
- Do not soften an invariant to make room for a new one. Two rules that both
  "strongly" apply make neither apply.
- Do not add emphasis to compensate for a rule being wrong. Rewrite the rule.
