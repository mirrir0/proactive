/**
 * A hand as pi-durable's `ExecutionEnv`, so the built-in `read`, `write`, `edit` and `bash`
 * tools run on a hand instead of in the brain's own process.
 *
 * This module is transport and translation only. It maps a hand's ops and result codes onto
 * the env's shapes, and refuses what a hand cannot do faithfully — a binary write, a rename, a
 * watcher. Every guarantee stays enforced on the hand: the roots, the executable allowlist, the
 * sandbox, the network policy, the deadlines and the output caps. A policy the brain could widen
 * is not a policy, so none of it is re-implemented here; the brain-side checks that do exist
 * refuse a call this adapter cannot represent, never one the hand would have allowed.
 */

import nodePath from "node:path";
import {
	err,
	ok,
	ExecutionError,
	FileError,
	type BinaryReader,
	type DirReader,
	type ExecutionEnv,
	type FileErrorCode,
	type FileInfo,
	type FileChange,
	type FileKind,
	type FileWatcher,
	type LineScan,
	type Result,
	type ShellExecOptions,
	type ShellExecResult,
	type TextLineReader,
	type WatchTarget,
} from "@earendil-works/pi-durable/env";
import type { HandCall, HandCallResult, HandOp, StreamName } from "./protocol.ts";
import { CommandGate } from "./gate.ts";

/** Chord's `Context`, taken from the interface rather than imported: mir depends on pi-durable's surface, not its internals. */
type Context = Parameters<ExecutionEnv["exec"]>[2];

/** What the adapter needs of a hand. `HandsClient` satisfies it as it is; a test fake is ten lines. */
export interface HandTransport {
	call(
		call: HandCall,
		options?: {
			onChunk?: (stream: StreamName, data: string) => void;
			timeoutMs?: number;
			signal?: AbortSignal;
		},
	): Promise<HandCallResult>;
}

export interface HandEnvOptions {
	/** The hand this environment is. Equal ids see the same files, which is what `edit` serialises an edit on. */
	endpointId: string;
	/** Where the hand's roots begin, as the hub reports them. Path arithmetic is done against it. */
	cwd: string;
	transport: HandTransport;
	/** Handed to every call; the hand clamps it to its own maximum. */
	timeoutMs?: number;
	/** Aborts every call this environment makes, for a task that was stopped. */
	signal?: AbortSignal;
	/** What this task's commands may do, before the hand decides what the machine may do. */
	gate?: CommandGate;
}

/** A refusal the hand gave, in the shape the env's callers branch on. */
type Failure = {
	ok: false;
	code: string;
	message: string;
	blocked: boolean;
	timedOut: boolean;
	/** Present when the command ran; a nonzero exit is a result, not a refusal. */
	exitCode?: number | null;
};
type Success = { ok: true; data: unknown };

const FILE_CODES: Readonly<Record<string, FileErrorCode>> = {
	ENOENT: "not_found",
	EACCES: "permission_denied",
	EPERM: "permission_denied",
	EISDIR: "is_directory",
	ENOTDIR: "not_directory",
	EINVAL: "invalid",
	// The hand's own policy refusals, which the env has no separate word for.
	"path-outside-roots": "permission_denied",
	"path-denied": "permission_denied",
	"exec-denied": "permission_denied",
	"shell-denied": "permission_denied",
	"bad-input": "invalid",
	"too-many-args": "invalid",
	ABORT_ERR: "aborted",
	cancelled: "aborted",
};

const EXEC_CODES: Readonly<Record<string, "aborted" | "timeout" | "shell_unavailable" | "spawn_error" | "unknown">> = {
	cancelled: "aborted",
	ABORT_ERR: "aborted",
	"exec-denied": "spawn_error",
	"shell-denied": "shell_unavailable",
	"bad-input": "spawn_error",
	"path-outside-roots": "spawn_error",
	"path-denied": "spawn_error",
};

function notSupported(what: string): FileError {
	return new FileError("not_supported", `a hand cannot ${what}`);
}

/** A hand's failure as a `FileError`: the code it gave, or `unknown` when it gave none. */
function fileErrorOf(failure: Failure, path: string): FileError {
	return new FileError(FILE_CODES[failure.code] ?? "unknown", failure.message, path);
}

/** A hand's failure as an `ExecutionError`: the one thing a caller must distinguish is a timeout. */
function executionErrorOf(failure: Failure): ExecutionError {
	if (failure.timedOut) return new ExecutionError("timeout", failure.message);
	if (failure.blocked) return new ExecutionError("spawn_error", `the hand's sandbox refused this: ${failure.message}`);
	return new ExecutionError(EXEC_CODES[failure.code] ?? "unknown", failure.message);
}

/**
 * Where the lines are in a file's bytes: the same answer `scanLines` gives, computed here
 * because a hand hands over bytes, not a line index.
 */
function scanLinesIn(bytes: Uint8Array, startLine: number, endLine: number | undefined): LineScan {
	const newlineAt: number[] = [];
	for (let index = 0; index < bytes.length; index += 1) {
		if (bytes[index] === 0x0a) newlineAt.push(index);
	}
	const newlines = newlineAt.length;
	const lineCount = newlines + 1;
	const start = Math.max(0, Math.min(Math.floor(startLine), lineCount));
	const stop = Math.max(start, Math.min(Math.floor(endLine ?? lineCount), lineCount));
	const lineStart = (line: number): number => (line === 0 ? 0 : (newlineAt[line - 1] ?? 0) + 1);
	const lineEnd = (line: number): number => (line < newlines ? (newlineAt[line] ?? bytes.length) : bytes.length);
	const from = lineStart(start);
	const to = stop > start ? lineEnd(stop - 1) : from;
	const firstLineEnd = lineEnd(start);
	const decode = (slice: Uint8Array): number => Buffer.byteLength(Buffer.from(slice).toString("utf8"));
	return {
		newlines,
		start: from,
		end: to,
		firstLineEnd,
		lastLineStart: stop > start ? lineStart(stop - 1) : from,
		selectedBytes: decode(bytes.subarray(from, to)),
		firstLineBytes: decode(bytes.subarray(from, firstLineEnd)),
	};
}

export class HandExecutionEnv implements ExecutionEnv {
	/** The file namespace: one hand is one namespace, whatever paths are used inside it. */
	readonly id: string;
	cwd: string;
	private readonly options: HandEnvOptions;

	constructor(options: HandEnvOptions) {
		this.options = options;
		this.id = `hand:${options.endpointId}`;
		this.cwd = options.cwd;
	}

	// ----- paths -----

	/** Local arithmetic. The hand checks the roots on the far end, and refuses what it refuses. */
	async absolutePath(path: string, _context?: Context): Promise<Result<string, FileError>> {
		return ok(nodePath.resolve(this.cwd, path));
	}

	async joinPath(parts: string[], _context?: Context): Promise<Result<string, FileError>> {
		return ok(nodePath.join(...parts));
	}

	// ----- reading -----

	async readTextFile(path: string, _context?: Context): Promise<Result<string, FileError>> {
		const result = await this.invoke("readFile", { path });
		if (!result.ok) return err(fileErrorOf(result, path));
		const content = (result.data as { content?: unknown } | null)?.content;
		if (typeof content !== "string") return err(new FileError("invalid", "the hand returned no text", path));
		return ok(content);
	}

	async readTextLines(
		path: string,
		options: { maxLines?: number } | undefined,
		_context?: Context,
	): Promise<Result<string[], FileError>> {
		const result = await this.invoke("readFile", {
			path,
			...(options?.maxLines === undefined ? {} : { limit: options.maxLines }),
		});
		if (!result.ok) return err(fileErrorOf(result, path));
		const content = (result.data as { content?: unknown } | null)?.content;
		if (typeof content !== "string") return err(new FileError("invalid", "the hand returned no text", path));
		return ok(linesOf(content));
	}

	async openTextLineReader(path: string, _context?: Context): Promise<Result<TextLineReader, FileError>> {
		const read = await this.readTextFile(path);
		if (!read.ok) return read;
		const lines = linesOf(read.value);
		let index = 0;
		return ok({
			readLine: async () => {
				if (index >= lines.length) return ok(undefined);
				const text = lines[index] ?? "";
				index += 1;
				return ok({ text, terminated: index < lines.length });
			},
			close: async () => {},
		});
	}

	async readBinaryFile(path: string, _context?: Context): Promise<Result<Uint8Array, FileError>> {
		const info = await this.fileInfo(path);
		if (!info.ok) return info;
		if (info.value.kind === "directory") return err(new FileError("is_directory", "that path is a directory", path));
		const result = await this.invoke("readBinary", { path });
		if (!result.ok) return err(fileErrorOf(result, path));
		return bytesOf(result.data, path);
	}

	async openBinaryReader(
		path: string,
		options: { noFollow?: boolean } | undefined,
		_context?: Context,
	): Promise<Result<BinaryReader, FileError>> {
		// A hand's stat follows a link, so it cannot report that the last component is one.
		if (options?.noFollow === true) return err(notSupported("report whether the last path component is a symlink"));
		const info = await this.fileInfo(path);
		if (!info.ok) return info;
		if (info.value.kind === "directory") return err(new FileError("is_directory", "that path is a directory", path));
		const env = this;
		return ok({
			info: async () => env.fileInfo(path),
			read: async (offset: number, length: number) => {
				const result = await env.invoke("readBinary", { path, offset, length });
				if (!result.ok) return err(fileErrorOf(result, path));
				return bytesOf(result.data, path);
			},
			scanLines: async (range: { startLine: number; endLine?: number }) => {
				const whole = await env.readBinaryFile(path);
				if (!whole.ok) return whole;
				return ok(scanLinesIn(whole.value, range.startLine, range.endLine));
			},
			close: async () => {},
		});
	}

	// ----- writing -----

	async writeFile(path: string, content: string | Uint8Array, _context?: Context): Promise<Result<void, FileError>> {
		// The hand's write is a text write; encoding bytes here would corrupt them silently.
		if (typeof content !== "string") return err(notSupported("write bytes; it writes text"));
		const result = await this.invoke("writeFile", { path, content });
		return result.ok ? ok(undefined) : err(fileErrorOf(result, path));
	}

	async appendFile(path: string, _content?: string | Uint8Array, _context?: Context): Promise<Result<void, FileError>> {
		// Read-then-write is not an append: it loses a concurrent writer, and this deployment has
		// already been bitten by two writers to one file. A shim that pretends would be worse.
		return err(new FileError("not_supported", "a hand has no append op", path));
	}

	async truncateFile(path: string, size: number, _context?: Context): Promise<Result<void, FileError>> {
		return err(new FileError("not_supported", `a hand has no truncate op, so ${String(size)} bytes cannot be cut`, path));
	}

	async flushFile(_path?: string, _context?: Context): Promise<Result<void, FileError>> {
		// Every hand write is a completed write on the far end's disk; there is no handle to flush.
		return ok(undefined);
	}

	async renameFile(sourcePath: string, _destinationPath?: string, _context?: Context): Promise<Result<void, FileError>> {
		return err(new FileError("not_supported", `a hand cannot rename; ${sourcePath} would need a move op`, sourcePath));
	}

	async createDir(path: string, _options?: { recursive?: boolean }, _context?: Context): Promise<Result<void, FileError>> {
		return err(new FileError("not_supported", "a hand cannot create a directory", path));
	}

	async remove(path: string, _options?: { recursive?: boolean; force?: boolean }, _context?: Context): Promise<Result<void, FileError>> {
		return err(new FileError("not_supported", "a hand cannot remove", path));
	}

	async createTempDir(prefix: string | undefined, _context?: Context): Promise<Result<string, FileError>> {
		return err(new FileError("not_supported", `a hand has no temporary directory to give ${prefix ?? ""}`.trim()));
	}

	async createTempFile(_options?: { prefix?: string; suffix?: string }, _context?: Context): Promise<Result<string, FileError>> {
		return err(new FileError("not_supported", "a hand has no temporary file to give"));
	}

	// ----- inspecting -----

	async fileInfo(path: string, _context?: Context): Promise<Result<FileInfo, FileError>> {
		const result = await this.invoke("stat", { path });
		if (!result.ok) return err(fileErrorOf(result, path));
		const data = result.data as { path?: string; size?: number; isDirectory?: boolean; mtimeMs?: number } | null;
		const resolved = data?.path ?? path;
		return ok({
			name: nodePath.basename(resolved),
			path: resolved,
			kind: data?.isDirectory === true ? "directory" : "file",
			size: data?.size ?? 0,
			mtimeMs: data?.mtimeMs ?? 0,
		});
	}

	async exists(path: string, _context?: Context): Promise<Result<boolean, FileError>> {
		const result = await this.invoke("stat", { path });
		if (result.ok) return ok(true);
		return result.code === "ENOENT" ? ok(false) : err(fileErrorOf(result, path));
	}

	async canonicalPath(path: string, _context?: Context): Promise<Result<string, FileError>> {
		const result = await this.invoke("realpath", { path });
		if (!result.ok) return err(fileErrorOf(result, path));
		const realPath = (result.data as { realPath?: unknown } | null)?.realPath;
		if (typeof realPath !== "string") return err(new FileError("invalid", "the hand returned no real path", path));
		return ok(realPath);
	}

	async listDir(path: string, _context?: Context): Promise<Result<FileInfo[], FileError>> {
		const result = await this.invoke("listDir", { path });
		if (!result.ok) return err(fileErrorOf(result, path));
		// Against the directory the hand resolved: the caller's word for it may be ".".
		const resolved = (result.data as { path?: unknown } | null)?.path;
		return ok(this.entriesOf(result.data, typeof resolved === "string" ? resolved : path));
	}

	async openDirReader(path: string, _context?: Context): Promise<Result<DirReader, FileError>> {
		// One call, paged here: the hand lists a directory in one answer, and a caller that pages
		// should not pay a round trip per page for a listing that already arrived.
		let remaining: FileInfo[] | undefined;
		const env = this;
		return ok({
			next: async (maxEntries: number) => {
				if (remaining === undefined) {
					const listed = await env.listDir(path);
					if (!listed.ok) return listed;
					remaining = listed.value;
				}
				const page = remaining.slice(0, Math.max(0, maxEntries));
				remaining = remaining.slice(page.length);
				return ok({ entries: page, done: remaining.length === 0 });
			},
			close: async () => {},
		});
	}

	async watch(
		_targets?: readonly WatchTarget[],
		_onChange?: (change: FileChange) => void,
		_context?: Context,
	): Promise<Result<FileWatcher, FileError>> {
		return err(notSupported("report changes to a file; a hand holds no watcher"));
	}

	// ----- running -----

	async exec(
		command: string | readonly string[],
		options: ShellExecOptions | undefined,
		context: Context,
	): Promise<Result<ShellExecResult, ExecutionError>> {
		// The one refusal worth making loudly: a string would run through a shell, and a hand runs argv.
		if (typeof command === "string") {
			return err(
				new ExecutionError(
					"shell_unavailable",
					"a hand runs argv, never a shell string: pass the command and its arguments as an array",
				),
			);
		}
		const argv = [...command];
		// The task's rule, checked before the machine's: a refusal here names the task's reason.
		const verdict = this.options.gate?.check({ argv }) ?? { kind: "allow" as const };
		if (verdict.kind === "block") return err(new ExecutionError("spawn_error", verdict.reason));
		const result = await this.invoke(
			"exec",
			{
				argv,
				...(options?.cwd === undefined ? {} : { cwd: options.cwd }),
				...(options?.env === undefined ? {} : { env: options.env }),
				...(options?.timeout === undefined ? {} : { timeoutMs: options.timeout }),
			},
			options?.onOutput === undefined
				? undefined
				: (stream, data) => options.onOutput?.(data, context, { stream }),
			context.abortSignal,
		);
		// A nonzero exit is a result, not a failure: the caller's tool decides what it means. A timeout
		// or a sandbox denial was cut off before it finished, so those stay errors.
		if (result.ok) return ok({ exitCode: 0 });
		if (!result.timedOut && !result.blocked && result.exitCode !== undefined) {
			return ok({ exitCode: result.exitCode ?? 0 });
		}
		return err(executionErrorOf(result));
	}

	/** A hand holds no session state, so there is nothing to shut down. */
	async cleanup(_context?: Context): Promise<void> {}

	// ----- internals -----

	private async invoke(
		op: HandOp,
		input: unknown,
		onChunk?: (stream: StreamName, data: string) => void,
		signal?: AbortSignal,
	): Promise<Success | Failure> {
		const abort = this.combinedSignal(signal);
		const result = await this.options.transport.call(
			{ op, input, endpointId: this.options.endpointId },
			{
				...(onChunk === undefined ? {} : { onChunk }),
				...(this.options.timeoutMs === undefined ? {} : { timeoutMs: this.options.timeoutMs }),
				...(abort === undefined ? {} : { signal: abort }),
			},
		);
		if (result.ok) return { ok: true, data: result.data };
		return {
			ok: false,
			code: result.code ?? "unknown",
			message: result.error ?? `the hand could not ${op}`,
			blocked: result.blocked === true,
			timedOut: result.timedOut === true,
			...(typeof result.exitCode === "number" ? { exitCode: result.exitCode } : {}),
		};
	}

	/** The task's stop and the caller's context, as one signal the transport can cancel on. */
	private combinedSignal(signal: AbortSignal | undefined): AbortSignal | undefined {
		const outer = this.options.signal;
		if (outer === undefined) return signal;
		if (signal === undefined) return outer;
		return AbortSignal.any([outer, signal]);
	}

	/** A listing as `FileInfo[]`, skipping kinds the env has no word for rather than calling them files. */
	private entriesOf(data: unknown, dir: string): FileInfo[] {
		const entries = (data as { entries?: unknown } | null)?.entries;
		if (!Array.isArray(entries)) return [];
		const out: FileInfo[] = [];
		for (const entry of entries) {
			const row = entry as { name?: unknown; type?: unknown; size?: unknown; mtimeMs?: unknown };
			if (typeof row.name !== "string") continue;
			const kind = kindOf(row.type);
			if (kind === undefined) continue;
			out.push({
				name: row.name,
				path: nodePath.join(dir, row.name),
				kind,
				size: typeof row.size === "number" ? row.size : 0,
				mtimeMs: typeof row.mtimeMs === "number" ? row.mtimeMs : 0,
			});
		}
		return out;
	}
}

/** The hand's word for an entry, as the env's; a fifo or a socket has no word here and is skipped. */
function kindOf(type: unknown): FileKind | undefined {
	if (type === "dir") return "directory";
	if (type === "file") return "file";
	if (type === "symlink") return "symlink";
	return undefined;
}

/** A file's text as lines, with a trailing newline as the terminator it is rather than an empty line. */
function linesOf(text: string): string[] {
	if (text === "") return [];
	const body = text.endsWith("\n") ? text.slice(0, -1) : text;
	return body === "" ? [] : body.split("\n");
}

function bytesOf(data: unknown, path: string): Result<Uint8Array, FileError> {
	const base64 = (data as { base64?: unknown } | null)?.base64;
	if (typeof base64 !== "string") return err(new FileError("invalid", "the hand returned no bytes", path));
	return ok(new Uint8Array(Buffer.from(base64, "base64")));
}
