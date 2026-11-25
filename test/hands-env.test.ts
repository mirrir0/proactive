/**
 * A hand as pi-durable's `ExecutionEnv`, with the real executor behind it in the same process:
 * what a caller of the env gets, without a socket or a child.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { HandExecutionEnv, type HandTransport } from "../src/hands/env.ts";
import { CommandGate, denyArguments, denyExecutables } from "../src/hands/gate.ts";
import { HandExecutor } from "../src/hands/executor.ts";
import { SecretRegistry } from "../src/security.ts";
import { createLogger } from "../src/telemetry.ts";
import { normalizePolicy } from "../src/hands/policy.ts";
import type { HandCall, HandCallResult, HandPolicy } from "../src/hands/protocol.ts";
import { rmDir, tmpDir } from "./helpers/fakes.ts";

const silentLog = createLogger({ level: "error", format: "json", write: () => {} });

function policy(roots: string[], overrides: Partial<HandPolicy> = {}): HandPolicy {
	return normalizePolicy({
		roots,
		allow: ["echo", "cat", "node", "git", "ls"],
		maxConcurrent: 0,
		defaultTimeoutMs: 5000,
		maxTimeoutMs: 10_000,
		maxOutputBytes: 4096,
		sandbox: "none" as const,
		...overrides,
	});
}

function executorOver(roots: string[], overrides: Partial<HandPolicy> = {}): HandExecutor {
	return new HandExecutor({
		policy: policy(roots, overrides),
		capabilities: { exec: true, shell: false, fs: "rw", git: true },
		secrets: new SecretRegistry(),
		log: silentLog,
	});
}

/** The env under test, and the calls it made, over a real executor in this process. */
function envOver(dir: string, overrides: Partial<HandPolicy> = {}) {
	const executor = executorOver([dir], overrides);
	const calls: HandCall[] = [];
	const transport: HandTransport = {
		async call(call, options): Promise<HandCallResult> {
			calls.push(call);
			const result = await executor.run(call.op, call.input, { onChunk: options?.onChunk });
			return { ...result, endpointId: call.endpointId ?? "space:test" };
		},
	};
	const env = new HandExecutionEnv({ endpointId: "space:test", cwd: dir, transport });
	return { env, calls, executor };
}

// ---------------------------------------------------------------------------
// The namespace
// ---------------------------------------------------------------------------

test("env: one hand is one file namespace, rooted where the hub said", async () => {
	const dir = tmpDir();
	try {
		const { env } = envOver(dir);
		assert.equal(env.id, "hand:space:test");
		assert.equal(env.cwd, dir);
		// Path arithmetic is local; the hand is what refuses an escape.
		const absolute = await env.absolutePath("notes/a.txt");
		assert.equal(absolute.ok && absolute.value, path.join(dir, "notes/a.txt"));
		const joined = await env.joinPath([dir, "notes", "a.txt"]);
		assert.equal(joined.ok && joined.value, path.join(dir, "notes", "a.txt"));
	} finally {
		rmDir(dir);
	}
});

test("env: a path outside the roots is refused by the hand and reads as permission_denied", async () => {
	const dir = tmpDir();
	try {
		const { env } = envOver(dir);
		const read = await env.readTextFile("../../etc/passwd");
		assert.equal(read.ok, false);
		assert.equal(!read.ok && read.error.code, "permission_denied");
		assert.equal(!read.ok && read.error.path, "../../etc/passwd");
	} finally {
		rmDir(dir);
	}
});

// ---------------------------------------------------------------------------
// Reading and writing
// ---------------------------------------------------------------------------

test("env: text round-trips, and a write of bytes is refused rather than encoded", async () => {
	const dir = tmpDir();
	try {
		const { env } = envOver(dir);
		const wrote = await env.writeFile("notes/a.txt", "hello\n");
		assert.equal(wrote.ok, true);
		const read = await env.readTextFile("notes/a.txt");
		assert.equal(read.ok && read.value, "hello\n");

		const bytes = await env.writeFile("notes/b.bin", new Uint8Array([1, 2, 3]));
		assert.equal(bytes.ok, false);
		assert.equal(!bytes.ok && bytes.error.code, "not_supported");
		// A refusal is a value, not a file: nothing was created.
		assert.equal(fs.existsSync(path.join(dir, "notes/b.bin")), false);
	} finally {
		rmDir(dir);
	}
});

test("env: lines, with a trailing newline as a terminator rather than an empty line", async () => {
	const dir = tmpDir();
	try {
		const { env } = envOver(dir);
		fs.writeFileSync(path.join(dir, "a.txt"), "one\ntwo\n");
		const lines = await env.readTextLines("a.txt", undefined);
		assert.deepEqual(lines.ok && lines.value, ["one", "two"]);
		const limited = await env.readTextLines("a.txt", { maxLines: 1 });
		assert.deepEqual(limited.ok && limited.value, ["one"]);

		const reader = await env.openTextLineReader("a.txt");
		assert.equal(reader.ok, true);
		if (!reader.ok) return;
		const first = await reader.value.readLine({} as never);
		assert.deepEqual(first.ok && first.value, { text: "one", terminated: true });
		const second = await reader.value.readLine({} as never);
		assert.deepEqual(second.ok && second.value, { text: "two", terminated: false });
		const end = await reader.value.readLine({} as never);
		assert.equal(end.ok && end.value, undefined);
	} finally {
		rmDir(dir);
	}
});

test("env: bytes come back as bytes, and a window is positional", async () => {
	const dir = tmpDir();
	try {
		const { env } = envOver(dir);
		const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
		fs.writeFileSync(path.join(dir, "pixel.png"), png);
		const whole = await env.readBinaryFile("pixel.png");
		assert.equal(whole.ok, true);
		assert.deepEqual(whole.ok && [...whole.value], [...png]);

		const reader = await env.openBinaryReader("pixel.png", undefined);
		assert.equal(reader.ok, true);
		if (!reader.ok) return;
		const window = await reader.value.read(2, 3, {} as never);
		assert.deepEqual(window.ok && [...window.value], [0x4e, 0x47, 0x0d]);
	} finally {
		rmDir(dir);
	}
});

test("env: a line scan locates the lines in the bytes", async () => {
	const dir = tmpDir();
	try {
		const { env } = envOver(dir);
		//         0 1  2 3  4  5 6 7 8
		fs.writeFileSync(path.join(dir, "a.txt"), "a\nbb\nccc\n");
		const reader = await env.openBinaryReader("a.txt", undefined);
		assert.equal(reader.ok, true);
		if (!reader.ok) return;
		const scan = await reader.value.scanLines({ startLine: 1, endLine: 2 }, {} as never);
		assert.equal(scan.ok, true);
		if (!scan.ok) return;
		assert.equal(scan.value.newlines, 3);
		assert.equal(scan.value.start, 2);
		assert.equal(scan.value.end, 4);
		assert.equal(scan.value.selectedBytes, 2);
		assert.equal(scan.value.firstLineEnd, 4);
		assert.equal(scan.value.lastLineStart, 2);
	} finally {
		rmDir(dir);
	}
});

// ---------------------------------------------------------------------------
// Inspecting
// ---------------------------------------------------------------------------

test("env: a file's kind, size and existence", async () => {
	const dir = tmpDir();
	try {
		const { env } = envOver(dir);
		fs.writeFileSync(path.join(dir, "a.txt"), "four");
		fs.mkdirSync(path.join(dir, "sub"));

		const file = await env.fileInfo("a.txt");
		assert.equal(file.ok, true);
		assert.equal(file.ok && file.value.kind, "file");
		assert.equal(file.ok && file.value.size, 4);
		assert.equal(file.ok && file.value.name, "a.txt");

		const directory = await env.fileInfo("sub");
		assert.equal(directory.ok && directory.value.kind, "directory");

		assert.equal(await env.exists("a.txt").then((r) => r.ok && r.value), true);
		assert.equal(await env.exists("nope.txt").then((r) => r.ok && r.value), false);
	} finally {
		rmDir(dir);
	}
});

test("env: the canonical path is where a link really goes, so two names serialise as one file", async () => {
	const dir = tmpDir();
	try {
		const { env } = envOver(dir);
		fs.writeFileSync(path.join(dir, "real.txt"), "x");
		fs.symlinkSync("real.txt", path.join(dir, "link.txt"));
		const canonical = await env.canonicalPath("link.txt");
		assert.equal(canonical.ok, true);
		assert.equal(canonical.ok && canonical.value, fs.realpathSync(path.join(dir, "real.txt")));
	} finally {
		rmDir(dir);
	}
});

test("env: a listing carries what a caller branches on, and pages without a round trip each", async () => {
	const dir = tmpDir();
	try {
		const { env, calls } = envOver(dir);
		fs.writeFileSync(path.join(dir, "a.txt"), "four");
		fs.writeFileSync(path.join(dir, "b.txt"), "x");
		fs.mkdirSync(path.join(dir, "sub"));

		const listed = await env.listDir(".");
		assert.equal(listed.ok, true);
		if (!listed.ok) return;
		const byName = new Map(listed.value.map((entry) => [entry.name, entry]));
		assert.equal(byName.get("a.txt")?.kind, "file");
		assert.equal(byName.get("a.txt")?.size, 4);
		assert.equal(byName.get("sub")?.kind, "directory");
		assert.equal(byName.get("a.txt")?.path, path.join(dir, "a.txt"));

		const reader = await env.openDirReader(".");
		assert.equal(reader.ok, true);
		if (!reader.ok) return;
		const first = await reader.value.next(2, {} as never);
		assert.equal(first.ok && first.value.entries.length, 2);
		assert.equal(first.ok && first.value.done, false);
		const second = await reader.value.next(2, {} as never);
		assert.equal(second.ok && second.value.entries.length, 1);
		assert.equal(second.ok && second.value.done, true);
		// One listing for the whole read, not one per page.
		assert.equal(calls.filter((call) => call.op === "listDir").length, 2);
	} finally {
		rmDir(dir);
	}
});

// ---------------------------------------------------------------------------
// Running
// ---------------------------------------------------------------------------

test("env: exec runs argv and reports the exit code, including a nonzero one", async () => {
	const dir = tmpDir();
	try {
		const { env } = envOver(dir);
		const ok = await env.exec(["echo", "hello"], undefined, {} as never);
		assert.deepEqual(ok.ok && ok.value, { exitCode: 0 });

		const failed = await env.exec(["node", "-e", "process.exit(3)"], undefined, {} as never);
		assert.equal(failed.ok, true, "a nonzero exit is a result, not an error");
		assert.deepEqual(failed.ok && failed.value, { exitCode: 3 });
	} finally {
		rmDir(dir);
	}
});

test("env: a shell string is refused rather than run, because a hand runs argv", async () => {
	const dir = tmpDir();
	try {
		const { env, calls } = envOver(dir);
		const result = await env.exec("echo hello && rm -rf /", undefined, {} as never);
		assert.equal(result.ok, false);
		assert.equal(!result.ok && result.error.code, "shell_unavailable");
		// Refused here, not sent: a string that reached the hand would be a policy decision the brain made.
		assert.equal(calls.length, 0);
	} finally {
		rmDir(dir);
	}
});

test("env: a program the hand does not allow is refused by the hand, not by the adapter", async () => {
	const dir = tmpDir();
	try {
		const { env } = envOver(dir);
		const result = await env.exec(["sed", "-i", "s/a/b/", "a.txt"], undefined, {} as never);
		assert.equal(result.ok, false);
		assert.equal(!result.ok && result.error.code, "spawn_error");
		assert.match(!result.ok ? result.error.message : "", /exec-denied/);
	} finally {
		rmDir(dir);
	}
});

test("env: exec streams each chunk with the stream it came from", async () => {
	const dir = tmpDir();
	try {
		const { env } = envOver(dir);
		const chunks: Array<{ text: string; stream: string }> = [];
		const result = await env.exec(["node", "-e", "console.log('out'); console.error('err')"], {
			onOutput: (text, _context, info) => chunks.push({ text, stream: info.stream }),
		}, {} as never);
		assert.equal(result.ok, true);
		assert.match(chunks.map((chunk) => chunk.text).join(""), /out/);
		assert.ok(chunks.some((chunk) => chunk.stream === "stderr" && chunk.text.includes("err")));
	} finally {
		rmDir(dir);
	}
});

// ---------------------------------------------------------------------------
// The task's rule, before the machine's
// ---------------------------------------------------------------------------

test("gate: a filter refuses a command the hand would have allowed", async () => {
	const dir = tmpDir();
	try {
		const gate = new CommandGate([denyExecutables(["git"]), denyArguments(["--force"])]);
		const transport = {
			async call(call: HandCall): Promise<HandCallResult> {
				return { ok: true, exitCode: 0, durationMs: 1, endpointId: call.endpointId ?? "space:test" };
			},
		};
		const env = new HandExecutionEnv({ endpointId: "space:test", cwd: dir, transport, gate });

		const pushed = await env.exec(["git", "push"], undefined, {} as never);
		assert.equal(pushed.ok, false);
		assert.equal(!pushed.ok && pushed.error.code, "spawn_error");
		assert.match(!pushed.ok ? pushed.error.message : "", /may not run `git`/);

		const forced = await env.exec(["echo", "--force"], undefined, {} as never);
		assert.equal(forced.ok, false);
		assert.match(!forced.ok ? forced.error.message : "", /containing `--force`/);

		// A command the gate does not name reaches the hand.
		const allowed = await env.exec(["echo", "fine"], undefined, {} as never);
		assert.equal(allowed.ok, true);
	} finally {
		rmDir(dir);
	}
});

test("gate: the first refusal decides, and no filters allows", () => {
	const first = new CommandGate([denyExecutables(["rm"]), denyArguments(["x"])]);
	assert.equal(first.check({ argv: ["rm", "x"] }).kind, "block");
	const reason = first.check({ argv: ["rm", "x"] });
	assert.match(reason.kind === "block" ? reason.reason : "", /^deny-executables:/);
	assert.equal(new CommandGate().check({ argv: ["rm", "-rf", "/"] }).kind, "allow");
});

test("gate: a program is named by its basename, so a path does not slip past", () => {
	const gate = new CommandGate([denyExecutables(["rm"])]);
	assert.equal(gate.check({ argv: ["/bin/rm", "-rf", "/"] }).kind, "block");
	assert.equal(gate.check({ argv: ["./node_modules/.bin/rm"] }).kind, "block");
	assert.equal(gate.check({ argv: ["/bin/echo", "rm"] }).kind, "allow");
});

// ---------------------------------------------------------------------------
// What a hand cannot do faithfully
// ---------------------------------------------------------------------------

test("env: the members a hand cannot do faithfully refuse with not_supported", async () => {
	const dir = tmpDir();
	try {
		const { env } = envOver(dir);
		const refusals = [
			await env.appendFile("a.txt", "x"),
			await env.truncateFile("a.txt", 1),
			await env.renameFile("a.txt", "b.txt"),
			await env.createDir("sub"),
			await env.remove("a.txt"),
			await env.createTempDir("mir"),
			await env.createTempFile(undefined),
			await env.watch([{ path: "a.txt" }], () => {}, {} as never),
			await env.openBinaryReader("a.txt", { noFollow: true }),
		];
		for (const refusal of refusals) {
			assert.equal(refusal.ok, false);
			assert.equal(!refusal.ok && refusal.error.code, "not_supported");
		}
		// A flush is a completed write on the far end's disk, so it is not a refusal.
		assert.equal((await env.flushFile("a.txt")).ok, true);
		assert.equal((await env.cleanup()), undefined);
	} finally {
		rmDir(dir);
	}
});
