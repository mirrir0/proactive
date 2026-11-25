/**
 * A scripted stand-in for a pi AgentSession.
 *
 * The scheduling logic under test (batching, reply attribution, event queueing,
 * retries, recovery) is not model logic. Replacing the session with a script
 * makes those behaviours deterministic and free to run, and lets a test
 * reproduce the exact hazard that motivated the fix — e.g. `detached: true`
 * makes `prompt()` resolve before the turn's work finishes, which is what pi
 * does when a message is queued with `streamingBehavior: "followUp"`.
 */

import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { AgentSessionLike, SessionFactory } from "../../src/session.ts";
import type { RunSeam } from "../../src/run.ts";
import type { WorkerTaskInput, WorkerTaskResult } from "../../src/worker-task.ts";
import type { ConversationId, TaskId, TaskOutcome } from "@earendil-works/pi-durable";

export type Step =
	| { type: "text"; text: string }
	| { type: "tool"; name: string; args?: Record<string, unknown> }
	| { type: "throw"; message: string }
	| { type: "sleep"; ms: number };

export type Script = (prompt: string, turn: number) => Step[] | Promise<Step[]>;

export interface ScriptedSessionOptions {
	script: Script;
	/**
	 * Resolve `prompt()` before the turn's steps finish (mimics a queued
	 * follow-up). `waitForIdle()` then awaits the real work.
	 */
	detached?: boolean;
}

export class ScriptedSession implements AgentSessionLike {
	readonly prompts: string[] = [];
	readonly calls: Array<{ name: string; args: Record<string, unknown>; result?: any }> = [];
	readonly customMessages: string[] = [];
	aborted = false;
	disposed = false;
	/** The text of the most recent prompt after its last tool call: what a run reports. */
	lastAnswer = "";

	private readonly listeners = new Set<(event: any) => void>();
	/** The tool surface this session was created with, for a test that asserts it. */
	readonly tools: ToolDefinition[];
	/** What the layer handed the session: the loader is where a test reads the system prompt. */
	readonly resourceLoader: unknown;
	private readonly options: ScriptedSessionOptions;
	private pending: Promise<void> | null = null;
	private streaming = false;
	private idleWaiters: Array<() => void> = [];

	constructor(tools: ToolDefinition[], options: ScriptedSessionOptions, resourceLoader?: unknown) {
		this.tools = tools;
		this.options = options;
		this.resourceLoader = resourceLoader;
	}

	get isStreaming(): boolean {
		return this.streaming;
	}

	get isIdle(): boolean {
		return !this.streaming && this.pending === null;
	}

	async prompt(text: string): Promise<void> {
		if (this.disposed) throw new Error("session disposed");
		this.prompts.push(text);
		this.lastAnswer = "";
		const turn = this.prompts.length;
		const steps = await this.options.script(text, turn);
		const run = this.runSteps(steps);
		this.streaming = true;

		if (this.options.detached) {
			// Resolve now; the turn continues in the background.
			this.pending = run.finally(() => {
				this.streaming = false;
				this.pending = null;
				this.releaseIdleWaiters();
			});
			return;
		}

		try {
			await run;
		} finally {
			this.streaming = false;
			this.releaseIdleWaiters();
		}
	}

	async waitForIdle(): Promise<void> {
		if (this.pending) {
			await this.pending;
			return;
		}
		if (!this.streaming) return;
		await new Promise<void>((resolve) => this.idleWaiters.push(resolve));
	}

	subscribe(listener: (event: any) => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	async abort(): Promise<void> {
		this.aborted = true;
	}

	async sendCustomMessage(message: any): Promise<void> {
		this.customMessages.push(String(message?.content ?? ""));
	}

	async dispose(): Promise<void> {
		this.disposed = true;
	}

	/** The prompt of the most recent turn. */
	get lastPrompt(): string {
		return this.prompts[this.prompts.length - 1] ?? "";
	}

	/** Names of tools called, in order. */
	get calledToolNames(): string[] {
		return this.calls.map((c) => c.name);
	}

	private releaseIdleWaiters(): void {
		const waiters = this.idleWaiters;
		this.idleWaiters = [];
		for (const resolve of waiters) resolve();
	}

	private emit(event: any): void {
		for (const listener of this.listeners) listener(event);
	}

	/** Honour tools swapped in after creation (WorkerRuntime.addTools / replaceMcpTools). */
	private currentTools(): ToolDefinition[] {
		const swapped = (this as any)._customTools;
		return Array.isArray(swapped) ? swapped : this.tools;
	}

	private async runSteps(steps: Step[]): Promise<void> {
		for (const step of steps) {
			if (step.type === "text") {
				// Text before a tool call is narration; the answer is what follows the last one.
				this.lastAnswer += step.text;
				this.emit({
					type: "message_update",
					assistantMessageEvent: { type: "text_delta", delta: step.text },
				});
				continue;
			}
			if (step.type === "throw") throw new Error(step.message);
			if (step.type === "sleep") {
				await new Promise((resolve) => setTimeout(resolve, step.ms));
				continue;
			}
			if (step.type === "tool") {
				this.lastAnswer = "";
				const tool = this.currentTools().find((t) => (t as any).name === step.name);
				if (!tool) throw new Error(`scripted session: unknown tool "${step.name}"`);
				const args = (step.args ?? {}) as any;
				const result = await (tool as any).execute(
					`call-${this.calls.length + 1}`,
					args,
					undefined,
					undefined,
					{},
				);
				this.calls.push({ name: step.name, args, result });
			}
		}
	}
}

/** Build a SessionFactory that hands out ScriptedSessions with the given script. */
export function scriptedFactory(options: ScriptedSessionOptions): {
	factory: SessionFactory;
	sessions: ScriptedSession[];
} {
	const sessions: ScriptedSession[] = [];
	const factory: SessionFactory = async (createOptions) => {
		const session = new ScriptedSession(createOptions.customTools ?? [], options, createOptions.resourceLoader);
		sessions.push(session);
		return session;
	};
	return { factory, sessions };
}

/**
 * The run seam over scripted sessions: one session per Thread, so `prompts`, `calls` and `tools`
 * stay the observables a test asserts on, and a run reports its answer rather than its deltas.
 */
export interface ScriptedRuns {
	runs: RunSeam;
	sessions: ScriptedSession[];
	/** The instructions the Router handed over, which is the run's system prompt. */
	readonly handed: { instructions: string };
	useTools: (tools: ToolDefinition[], instructions?: string) => void;
	/** What the Router dispatched, in order: the brief, the agent, and the hand. */
	readonly dispatched: WorkerTaskInput[];
	/** Anchors the Router stopped. */
	readonly stopped: string[];
	/** Text the pass-through path delivered into a Worker. */
	readonly steered: Array<{ anchorId: string; text: string }>;
	/** The Worker's answer, as its transcript would hold it. Resolves the Router's wait. */
	settle: (anchorId: string, text: string) => void;
	/** A Worker that ended without an answer. */
	fail: (anchorId: string, reason: string) => void;
	/** The anchor itself failed, so the Worker never spoke. */
	crash: (anchorId: string, reason: string) => void;
	/** The next dispatch is refused, as a run layer that cannot start one would. */
	failNextWith: string | undefined;
}

interface FakeWorker {
	anchorId: number;
	conversationId: number;
	input: WorkerTaskInput;
	done: Promise<TaskOutcome<WorkerTaskResult>>;
	resolve: (outcome: TaskOutcome<WorkerTaskResult>) => void;
	reject: (error: Error) => void;
}

export function scriptedRuns(options: ScriptedSessionOptions): ScriptedRuns {
	const dispatched: WorkerTaskInput[] = [];
	const stopped: string[] = [];
	const steered: Array<{ anchorId: string; text: string }> = [];
	const answers = new Map<number, string>();
	const workers = new Map<number, FakeWorker>();
	let anchors = 0;
	let failNextWith: string | undefined;
	const sessions: ScriptedSession[] = [];
	const byKey = new Map<string, ScriptedSession>();
	const handed = { instructions: "" };
	let tools: ToolDefinition[] = [];
	const runs: RunSeam = {
		async run(key: string, prompt: string) {
			let session = byKey.get(key);
			if (session === undefined) {
				session = new ScriptedSession(tools, options);
				sessions.push(session);
				byKey.set(key, session);
			}
			await session.prompt(prompt);
			await session.waitForIdle();
			return { answer: session.lastAnswer, steered: false };
		},
		// A run is live exactly while its session streams, which is the condition the Router checks.
		// The steered text is not delivered into the script: what a test asserts here is the Router's
		// decision not to start a second prompt, and `run.test.ts` proves delivery against the Harness.
		async steer(key: string) {
			return byKey.get(key)?.isStreaming ?? false;
		},
		async abort(key: string) {
			await byKey.get(key)?.abort();
		},
		async dispose() {
			for (const session of byKey.values()) await session.dispose();
		},
		// A dispatch returns at once and the Router waits separately, which is the whole point of
		// the background anchor: the fake has to be able to answer later than the dispatch.
		async dispatchWorker(_threadId, input) {
			if (failNextWith !== undefined) {
				const reason = failNextWith;
				failNextWith = undefined;
				throw new Error(reason);
			}
			anchors += 1;
			const anchorId = anchors;
			const conversationId = anchors;
			dispatched.push(input);
			let resolve!: (outcome: TaskOutcome<WorkerTaskResult>) => void;
			let reject!: (error: Error) => void;
			const done = new Promise<TaskOutcome<WorkerTaskResult>>((r, j) => {
				resolve = r;
				reject = j;
			});
			workers.set(anchorId, { anchorId, conversationId, input, done, resolve, reject });
			return anchorId as TaskId<WorkerTaskResult>;
		},
		async waitWorker(anchorId) {
			const worker = workers.get(anchorId);
			if (worker === undefined) throw new Error(`no such anchor: ${String(anchorId)}`);
			return await worker.done;
		},
		async stopWorker(anchorId) {
			stopped.push(String(anchorId));
			workers.get(anchorId)?.resolve({ status: "aborted", reason: "stopped" });
		},
		async workerConversationOf(anchorId) {
			return workers.get(anchorId)?.conversationId as ConversationId | undefined;
		},
		async steerWorker(anchorId, text) {
			steered.push({ anchorId: String(anchorId), text });
			return true;
		},
		async markEventFor() {},
		async answerOf(conversationId) {
			return answers.get(conversationId) ?? "";
		},
	};
	return {
		runs,
		sessions,
		handed,
		dispatched,
		stopped,
		steered,
		settle: (anchorId, text) => {
			const worker = workers.get(Number(anchorId));
			if (worker === undefined) throw new Error(`no such anchor: ${anchorId}`);
			answers.set(worker.conversationId, text);
			worker.resolve({
				status: "completed",
				result: { taskId: worker.input.taskId, conversationId: worker.conversationId as ConversationId, status: "done" },
			});
		},
		crash: (anchorId, reason) => {
			const worker = workers.get(Number(anchorId));
			if (worker === undefined) throw new Error(`no such anchor: ${anchorId}`);
			worker.reject(new Error(reason));
		},
		get failNextWith() {
			return failNextWith;
		},
		set failNextWith(reason: string | undefined) {
			failNextWith = reason;
		},
		fail: (anchorId, reason) => {
			const worker = workers.get(Number(anchorId));
			if (worker === undefined) throw new Error(`no such anchor: ${anchorId}`);
			worker.resolve({
				status: "completed",
				result: {
					taskId: worker.input.taskId,
					conversationId: worker.conversationId as ConversationId,
					status: "failed",
					reason,
				},
			});
		},
		useTools: (next, instructions) => {
			tools = next;
			if (instructions !== undefined) handed.instructions = instructions;
		},
	};
}
