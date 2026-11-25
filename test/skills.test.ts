/**
 * The brain's skills.
 *
 * What these hold: that a session is advertised the brain's own skills and
 * nothing else, that the allow-list is what keeps the host machine out, and that
 * `use_skill` reads a real body and refuses an unknown name with the list.
 *
 * The leak being tested is not hypothetical. Before this, the Router session
 * passed no resource loader, so the SDK built the default one — which scans
 * `~/.pi/agent/skills` as well as the agent dir. Measured on a developer machine:
 * 63 skills advertised, none of them the brain's.
 */

import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import {
	ROLE_SKILLS,
	SKILL_NAMES,
	SKILLS_ROOT,
	brainResourceLoader,
	brainSkills,
	listSkills,
	readSkill,
	skillBody,
	skillCatalogue,
	skillsFor,
	useSkillTool,
	type BrainRole,
} from "../src/skills.ts";
import { ROUTER_TOOL_NAMES, ROUTER_INVARIANTS } from "../src/router.ts";
import { WORKER_TOOL_NAMES, WORKER_INVARIANTS } from "../src/worker-task.ts";
import { createWorkerTools } from "../src/worker-tools.ts";
import { execTool } from "../src/hand-tools.ts";
import { createHandTools } from "../src/hands/tools.ts";

function tempDir(prefix = "mir-skills-"): string {
	return mkdtempSync(join(tmpdir(), prefix));
}

function plant(root: string, name: string, description = `The ${name} skill.`): void {
	mkdirSync(join(root, name), { recursive: true });
	writeFileSync(
		join(root, name, "SKILL.md"),
		`---\nname: ${name}\ndescription: ${description}\n---\n\nInstructions for ${name}.\n`,
	);
}

test("a session is advertised the brain's own skills", async () => {
	const dir = tempDir();
	const skills = await brainSkills({ cwd: dir, agentDir: join(dir, "agent") });
	const names = skills.map((skill) => skill.name).sort();
	assert.deepEqual(names, [...SKILL_NAMES], "exactly the built-ins, nothing else");
});

test("every advertised skill is a file under the brain's own roots", async () => {
	// The property, not the count: whatever else is on this machine, a skill a
	// session can see came from the package or from its own agent dir.
	const dir = tempDir();
	const agentDir = join(dir, "agent");
	const skills = await brainSkills({ cwd: dir, agentDir });
	for (const skill of skills) {
		assert.ok(
			skill.filePath.startsWith(SKILLS_ROOT) || skill.filePath.startsWith(agentDir),
			`${skill.name} came from ${skill.filePath}, which is not a brain root`,
		);
	}
});

test("a skill in the working directory is not discovered, even though it is there", async () => {
	// A Worker's working directory is the member's space, and a space can be
	// shared. A `SKILL.md` in it is a teammate's text, not an instruction this
	// brain follows — so the loader's cwd does not grant skills.
	const dir = tempDir();
	plant(dir, "from-the-folder", "Instructions someone dropped in a folder.");
	const skills = await brainSkills({ cwd: dir, agentDir: join(dir, "agent") });
	assert.ok(
		!skills.some((skill) => skill.name === "from-the-folder"),
		"a skill in the working directory reached the session",
	);
});

test("a skill in the session's own agent dir is discovered", async () => {
	// The other half of the allow-list: what a brain installs for itself is real.
	const dir = tempDir();
	const agentDir = join(dir, "agent");
	plant(join(agentDir, "skills"), "mine", "A skill this brain installed for itself.");
	const skills = await brainSkills({ cwd: dir, agentDir });
	const names = skills.map((skill) => skill.name);
	assert.ok(names.includes("mine"), `expected the agent dir's skill, saw ${names.join(", ")}`);
	assert.ok(names.includes("dispatch"), "and the built-ins are still there");
});

test("a skill's body is its instructions, without the frontmatter", async () => {
	const body = await readSkill("dispatch");
	assert.ok(body.length > 200, "the dispatch skill has its instructions");
	assert.ok(!body.startsWith("---"), "the frontmatter is not part of the body");
	// Prose wraps in the file, so the assertion reads it as a sentence.
	assert.match(body.replace(/\s+/g, " "), /If you are unsure whether it is a quick reply, it is not a quick reply/);
});

test("every built-in is a real, loadable skill with a routing description", async () => {
	for (const name of SKILL_NAMES) {
		const body = await readSkill(name);
		assert.ok(body.length > 100, `${name} has instructions`);
	}
	// The description is what decides whether the model loads it, so it has to say
	// when the skill applies, not only what it is.
	const skills = await brainSkills({ cwd: tempDir(), agentDir: join(tempDir(), "agent") });
	for (const skill of skills) {
		assert.match(
			skill.description ?? "",
			/\bUse\b/,
			`${skill.name}'s description does not say when to use it`,
		);
	}
});

test("use_skill returns the body, and an unknown name says what exists", async () => {
	const tool = useSkillTool("router");
	const found = await tool.execute("call-1", { name: "conclusion" }, undefined, undefined, undefined as never);
	const text = (found.content[0] as { text: string }).text;
	assert.match(text, /The last assistant message after your last tool call is the answer/);

	const missing = await tool.execute("call-2", { name: "nope" }, undefined, undefined, undefined as never);
	const said = (missing.content[0] as { text: string }).text;
	assert.equal(missing.isError, true);
	assert.match(said, /You have no skill called/);
	assert.match(said, /Your skills are: chat-title, conclusion, dispatch/);
});

test("use_skill refuses another role's procedure, and names its own", async () => {
	// A Worker told to read `dispatch` reads "You do not do work. A Worker does" — false for
	// the thing that does the work — and a Router told to read `hands` is told about an
	// `exec` it has no tool for. The refusal is the same list the catalogue advertises.
	const router = useSkillTool("router");
	const denied = await router.execute("call-1", { name: "hands" }, undefined, undefined, undefined as never);
	assert.equal(denied.isError, true);
	assert.match((denied.content[0] as { text: string }).text, /chat-title, conclusion, dispatch/);

	const worker = useSkillTool("worker");
	const own = await worker.execute("call-2", { name: "hands" }, undefined, undefined, undefined as never);
	assert.equal(own.isError, undefined);
	assert.match((own.content[0] as { text: string }).text, /`exec\(\{ argv \}\)`/);
});

test("a skill name cannot walk out of the skills folder", async () => {
	await assert.rejects(() => readSkill("../../etc/passwd"), /not a skill name/);
});

test("the frontmatter is stripped wherever it ends", () => {
	assert.equal(skillBody("---\nname: x\n---\n\nBody.\n"), "Body.");
	assert.equal(skillBody("no frontmatter here"), "no frontmatter here");
});

test("the listed skills are the folder's, sorted", async () => {
	assert.deepEqual(await listSkills(), [...SKILL_NAMES]);
});

test("the Router's prompt is its own: no coding-assistant framing, no path, and it lists its skills", async () => {
	const dir = tempDir("mir-prompt-");
	const loader = await brainResourceLoader({
		cwd: dir,
		agentDir: join(dir, "agent"),
		invariants: ["an invariant"],
		skills: skillsFor("router"),
		systemPrompt: ["You are one person's assistant, in a chat with them.", await skillCatalogue("router")]
			.filter((part) => part !== "")
			.join("\n\n"),
		hideCwd: true,
	});
	const rendered = (await loader.getSystemPrompt()) ?? "";
	// pi's preamble is gone, and with it the directory it would have named — a Router
	// has no filesystem, and a path in its prompt is a path it quotes as the person's.
	assert.equal(/coding assistant running inside pi/.test(rendered), false, "not pi's preamble");
	assert.equal(rendered.includes(dir), false, "no working directory in the prompt");
	assert.match(rendered, /You are one person's assistant/, "its own framing");
	assert.match(rendered, /use_skill/, "and how to read a skill");
	assert.match(rendered, /`dispatch`/, "the skills listed by name");
});

/**
 * The role split, and the drift it prevents.
 *
 * Every skill costs tokens in every session that reads it, and a procedure naming a tool the
 * reader does not have is worse than absent: it reads as an instruction and produces a failed
 * call. These hold the catalogue, the tool surface and the prose to one list each, because the
 * three drifted apart silently before.
 */

const ROLES: BrainRole[] = ["router", "worker"];

function roleTools(role: BrainRole): readonly string[] {
	return role === "router" ? ROUTER_TOOL_NAMES : WORKER_TOOL_NAMES;
}

function roleInvariants(role: BrainRole): readonly string[] {
	return role === "router" ? ROUTER_INVARIANTS : WORKER_INVARIANTS;
}

test("a role is advertised only the skills it has the tools to follow", async () => {
	for (const role of ROLES) {
		const dir = tempDir();
		const skills = await brainSkills({ cwd: dir, agentDir: join(dir, "agent"), skills: skillsFor(role) });
		const names = skills.map((skill) => skill.name).sort();
		assert.deepEqual(names, [...skillsFor(role)].sort(), `${role} was advertised the wrong skills`);

		// And the catalogue it is told about is the same list, not a second one.
		const catalogue = await skillCatalogue(role);
		for (const other of SKILL_NAMES) {
			const listed = catalogue.includes(`\`${other}\``);
			assert.equal(listed, skillsFor(role).includes(other), `${role}'s catalogue disagrees about ${other}`);
		}
	}
});

test("every built-in is assigned to a role, and every assignment is a built-in", () => {
	const assigned = new Set<string>();
	for (const role of ROLES) {
		for (const name of ROLE_SKILLS[role]) {
			assert.ok(
				(SKILL_NAMES as readonly string[]).includes(name),
				`${role} is assigned "${name}", which is not a built-in skill`,
			);
			assigned.add(name);
		}
	}
	for (const name of SKILL_NAMES) {
		assert.ok(assigned.has(name), `"${name}" has a folder but no role reads it`);
	}
});

test("every skill carries an owner, so staleness has somewhere to go", async () => {
	// The maintenance story starts here: a scanner can flag a contradiction, but only the
	// owner can decide which side is right.
	for (const name of SKILL_NAMES) {
		const raw = await readFile(join(SKILLS_ROOT, name, "SKILL.md"), "utf8");
		const frontmatter = raw.slice(0, raw.indexOf("\n---", 3));
		assert.match(frontmatter, /^\s+owner:\s*\S+/m, `${name} has no owner in its frontmatter`);
	}
});

test("a skill names no tool the role that reads it does not have", async () => {
	// `respond_<channel>` is a pattern, not a name: each Channel adds its own response tool.
	const PATTERN = /^respond_/;
	for (const role of ROLES) {
		const tools = roleTools(role);
		for (const name of skillsFor(role)) {
			const raw = await readFile(join(SKILLS_ROOT, name, "SKILL.md"), "utf8");
			// Backticked identifiers are how these files name a tool. Anything else is prose.
			for (const match of raw.matchAll(/`([a-z][a-z0-9_]*)`/g)) {
				const word = match[1]!;
				if (PATTERN.test(word)) continue;
				// Only words shaped like a tool and known to some role are checked: a skill
				// also backticks fields (`endpoint`), modes (`parent`) and words of art.
				if (!tools.includes(word)) {
					assert.ok(
						!allToolNames().includes(word),
						`${name} (read by the ${role}) names \`${word}\`, which the ${role} does not have`,
					);
				}
			}
		}
	}
});

test("no rule lives in both an invariant and a skill", async () => {
	// The Router's own comment says it: "The skill is the only copy: a rule stated twice
	// drifts." It had drifted — the machinery paragraph was in both. A shared sentence is
	// the detectable form of the problem.
	const normalise = (text: string) => text.replace(/[*`"“”]/g, "").replace(/\s+/g, " ").trim();
	for (const role of ROLES) {
		const invariants = roleInvariants(role).map(normalise);
		for (const name of skillsFor(role)) {
			const body = normalise(await readSkill(name));
			for (const invariant of invariants) {
				// Longest shared run, not whole-string equality: a copy is usually reworded.
				const shared = longestSharedRun(invariant, body, 12);
				assert.ok(
					shared === undefined,
					`the ${role} reads the same rule twice: "${shared}" is in both an invariant and ${name}`,
				);
			}
		}
	}
});

function allToolNames(): string[] {
	return [...ROUTER_TOOL_NAMES, ...WORKER_TOOL_NAMES];
}

/** The longest run of words present in both, when it reaches `minWords`. */
function longestSharedRun(a: string, b: string, minWords: number): string | undefined {
	const words = a.split(" ");
	for (let size = words.length; size >= minWords; size--) {
		for (let start = 0; start + size <= words.length; start++) {
			const run = words.slice(start, start + size).join(" ");
			if (b.includes(run)) return run;
		}
	}
	return undefined;
}

test("the Worker's declared tools are the ones its registry installs", async () => {
	// The other half of the loop: WORKER_TOOL_NAMES is what `hands` and `subagents` are held
	// to, so it must be a subset of what the Worker can actually be offered. The hand's
	// capabilities narrow the set when the conversation is configured; nothing may add to it.
	const controls = {
		release: () => false,
		unsubscribe: () => {},
		message: async () => ({ ok: true }),
		stopChild: async () => ({ ok: true }),
		dispatchChild: async () => ({ ok: true, text: "" }),
	};
	const built = [
		// The library's file and shell tools, which reach the machine through the hand.
		"read",
		"write",
		"edit",
		"bash",
		execTool.name,
		...createWorkerTools(controls).map((tool) => tool.name),
		"use_skill",
	];
	const declared: readonly string[] = WORKER_TOOL_NAMES;
	for (const name of built) {
		assert.ok(declared.includes(name), `the Worker is offered \`${name}\`, which is not declared`);
	}
	// And the ones the skills rely on are in the built set, not merely declared.
	for (const name of ["exec", "read", "write", "edit", "dispatch_task", "message"]) {
		assert.ok(built.includes(name), `the Worker does not have \`${name}\`, which its skills name`);
	}
});
