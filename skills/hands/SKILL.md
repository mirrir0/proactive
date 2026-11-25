---
name: hands
description: Work on the machine the member pointed you at — files, commands, git — instead of inside this process. Use whenever a task needs to read, write, run or search anything on disk.
metadata:
  owner: anomalous
---

Execution happens on a hand: an execution environment with a filesystem, a policy and a name.
This process has none of them, so the hand's tools are the only way anything on disk changes.

- `exec({ argv })` runs a command there. argv form: the first element is the program, the
  rest are its arguments. There is no shell, so `&&`, pipes, globs and redirection are not
  interpreted — write the command the way the program receives it.
- `read`, `write` and `edit` touch its files, confined to the hand's roots. A path outside
  them is refused, and that refusal is the answer — do not retry it another way.
- Git is a command: `exec({ argv: ["git", "status", "--porcelain"] })`. It runs on the
  machine, with that machine's own credentials and its own remote.

**A command that finishes is not a job.** `exec` returns when the command is done — a
search, a build, a test run, a `git` call. Run it normally and read the result.

**A command that does not exit is not something to wait for.** There is no `background`
here and nothing notifies you when a server comes up: a command that runs forever holds
your run forever. Start what you need, read what it printed, and stop it — a process left
listening on a port outlives the task that started it.

Where a thing lives decides where you look for it: a file on this hand is found by its
name on disk; a record in a connected service is found through that service. They do not
overlap.

## The hand is the one you were given

Your brief names the hand and where its files start. That is the whole list: there is no
second machine to fall back to, and no tool that lists others.

Relative paths begin at the hand's root, which is what the brief says.
