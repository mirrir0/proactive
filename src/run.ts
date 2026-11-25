/**
 * The durable run layer: one conversation per Thread, a submission per input, and an answer that
 * is one entry rather than a concatenation of deltas.
 *
 * A **run** is the turns from an input to its final answer; a **turn** is one model response and
 * its tool calls. The Harness owns both, so this module owns only what mir adds: which Thread is
 * which conversation, what an input is for this system (a steer while a run works, a follow-up
 * when it does not), and the one answer a caller reads back.
 *
 * It holds no session cache and no batching timer. Warmth is the Harness's (`contextRetentionMs`)
 * and batching is a submission boundary, which is the difference between a queue of strings and
 * a queue of things the library knows how to place.
 */

import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { markStopped, runKeyOf } from "./run-doc.ts";
import { WorkerTask, workerConversationOf, type WorkerTaskInput, type WorkerTaskResult } from "./worker-task.ts";
import { EventDoc, createWorkerTools, type WorkerControls } from "./worker-tools.ts";
import { CodingTools } from "@earendil-works/pi-durable/tools";
import {
	AssistantEntry,
	Harness,
	LiveDoc,
	createRegistry,
	defineExtension,
	type Conversation,
	type ConversationId,
	type HarnessOptions,
	type LiveState,
	type ModelRef,
	type Storage,
	type TaskId,
	type TaskOutcome,
	type ToolRegistration,
} from "@earendil-works/pi-durable";
import type { Models } from "@earendil-works/pi-ai";

/** Chord's `Context`, taken from the Harness rather than imported: mir depends on pi-durable's surface. */
type Context = Parameters<Harness["root"]>[0];

export interface RunLayerOptions {
	storage: Storage;
	models: Models;
	/** The model a conversation runs with. */
	model: ModelRef;
	/** Every tool a Router or a Worker may be offered; a conversation selects from it. */
	tools?: readonly ToolRegistration[];
	/** The system prompt's instructions section. */
	instructions?: string;
	/** Tool rounds one run may take. Unset: the library's default, which is no limit. */
	maxTurns?: number;
	/** A stream that stalls longer than this fails the request. */
	streamTimeoutMs?: number;
	/** Where each Thread's conversation is remembered. Absent: in memory, for this process. */
	links?: RunLinks;
	/** The environment a conversation runs in: its hand, or nothing (ADR 0008). */
	env?: HarnessOptions["env"];
	/** What a Worker's control tools may ask of the Router. Absent: a Worker has no such tools. */
	controls?: WorkerControls;
}

/** Thread → conversation, so a run lands in the same transcript next time. */
export interface RunLinks {
	get(threadId: string): ConversationId | undefined;
	set(threadId: string, conversationId: ConversationId): void;
}

/** What a caller needs of a run layer. Injected, so a test drives runs without a Harness. */
export interface RunSeam {
	/** One input for one Thread: a run in flight is steered, an idle one starts. */
	run(threadId: string, input: string): Promise<RunResult>;
	/** Deliver an input into the run already working; false when nothing is working. */
	steer(threadId: string, input: string): Promise<boolean>;
	/** Stop this Thread's run. */
	abort(threadId: string): Promise<void>;
	/** Start a Worker: a background anchor in `threadId`'s conversation that owns the Worker's own. */
	dispatchWorker(threadId: string, input: WorkerTaskInput): Promise<TaskId<WorkerTaskResult>>;
	/** Resolve when the Worker's run ends, with what it ended as. */
	waitWorker(anchorId: TaskId<WorkerTaskResult>): Promise<TaskOutcome<WorkerTaskResult>>;
	/** Stop a Worker and everything it owns. */
	stopWorker(anchorId: TaskId): Promise<void>;
	/** The Worker's own conversation, once its anchor has prepared one. */
	workerConversationOf(anchorId: TaskId): Promise<ConversationId | undefined>;
	/** Deliver an event into the Worker's conversation, starting its run when it is idle. */
	steerWorker(anchorId: TaskId, text: string): Promise<boolean>;
	/** Record which event that was, so the Worker's `release_event` can name it. */
	markEventFor(anchorId: TaskId, eventId: string, threadId: string): Promise<void>;
	/** The words a Worker finished with: one entry, not a stream of deltas. */
	answerOf(conversationId: ConversationId): Promise<string>;
	dispose(): Promise<void>;
}

export interface RunResult {
	/** The run's answer, or its last words when it ended without one. */
	answer: string;
	/** Why the run ended without an answer, when it did. */
	failure?: string;
	/** It steered a run already in flight rather than starting one. */
	steered: boolean;
}

export class RunLayer implements RunSeam {
	private readonly options: RunLayerOptions;
	private readonly harness: Harness;
	private readonly conversations = new Map<string, ConversationId>();
	private readonly links: RunLinks;
	private readonly context: Context = BACKGROUND_CONTEXT;
	private closed = false;

	private constructor(options: RunLayerOptions, harness: Harness) {
		this.options = options;
		this.harness = harness;
		this.links = options.links ?? this.conversations;
	}

	static async open(options: RunLayerOptions): Promise<RunLayer> {
		const registry = createRegistry();
		// The built-in file and shell tools: they reach the machine through the conversation's env,
		// which is its hand. A conversation with no hand simply has no files.
		registry.install(CodingTools);
		registry.install(defineExtension({ name: "mir.workers", tasks: [WorkerTask] }));
		if (options.controls !== undefined) {
			registry.install(defineExtension({ name: "mir.worker-tools", tools: createWorkerTools(options.controls) }));
		}
		if (options.tools !== undefined && options.tools.length > 0) {
			registry.install(defineExtension({ name: "mir", tools: [...options.tools] }));
		}
		const harness = await Harness.open(
			options.storage,
			{
				models: options.models,
				registry,
				// A brain that is idle must not be kept alive by a scheduler timer, for the same
				// reason mir unrefs its own: something else (pm2, a socket) is what holds it open.
				setTimer: (callback, delayMs) => {
					const timer = setTimeout(callback, delayMs);
					timer.unref?.();
					return () => clearTimeout(timer);
				},
				...(options.streamTimeoutMs === undefined
					? {}
					: { settings: { stream: { timeoutMs: options.streamTimeoutMs } } }),
				...(options.env === undefined ? {} : { env: options.env }),
			},
			BACKGROUND_CONTEXT,
		);
		const layer = new RunLayer(options, harness);
		// A process that died mid-run left work; this is the whole point of the layer.
		harness.resume();
		return layer;
	}

	/** One input for one Thread. A run in flight is steered; an idle one starts. */
	async run(threadId: string, input: string): Promise<RunResult> {
		const conversation = await this.conversationFor(threadId);
		const busy = await this.busy(conversation);
		const submission = await conversation.submit(
			{ type: "input", content: input, ...(busy ? { whenBusy: "steer" as const } : {}) },
			this.context,
		);
		const settled = await submission.wait(this.context);
		// `pi.live.run` is gone once a run ends, so turn counting is the library's while it lives
		// (`live()`) and `runFailure` is the durable record of how it ended.
		const live = await this.harness.snapshot(LiveDoc, conversation.id, this.context);
		if (settled.status !== "done" || settled.answer === undefined) {
			return {
				answer: await this.lastWords(conversation),
				...(live?.runFailure === undefined ? {} : { failure: live.runFailure.reason }),
				steered: busy,
			};
		}
		const entry = await conversation.commit((tx) => tx.entry(AssistantEntry, settled.answer!), this.context);
		return { answer: textOf(entry), steered: busy };
	}

	/**
	 * Deliver an input into the run already working, or say there is none. `whenIdle: "reject"`
	 * is what makes this a question rather than a second run: a steer on an idle conversation
	 * would start one, and the Router is what decides whether a new run should start.
	 */
	async steer(threadId: string, input: string): Promise<boolean> {
		const id = this.links.get(threadId);
		if (id === undefined) return false;
		const conversation = await this.harness.conversation(id, this.context);
		if (conversation === undefined) return false;
		try {
			await conversation.submit(
				{ type: "input", content: input, whenBusy: "steer", whenIdle: "reject" },
				this.context,
			);
			return true;
		} catch {
			// `ConversationIdle`: nothing is working, so the caller queues it as the next run.
			return false;
		}
	}

	/** Stop this Thread's run: queued inputs are withdrawn, its tasks aborted, and the stop recorded. */
	async abort(threadId: string): Promise<void> {
		const id = this.links.get(threadId);
		if (id === undefined) return;
		const conversation = await this.harness.conversation(id, this.context);
		if (conversation === undefined) return;
		const live = await this.harness.snapshot(LiveDoc, id, this.context);
		await conversation.abort(this.context);
		// Committed after the abort, so a dispatch the model had already started cannot slip past it.
		if (live?.run !== undefined) await markStopped(conversation, runKeyOf(live), this.context);
	}

	/** The live state a UI reads: the run, its turns, its tool calls, why it failed. */
	async live(threadId: string): Promise<LiveState | undefined> {
		const id = this.links.get(threadId);
		if (id === undefined) return undefined;
		return await this.harness.snapshot(LiveDoc, id, this.context);
	}

	/** One dispatch: a background anchor, so a stop in this chat does not reach the work (ADR 0008). */
	async dispatchWorker(threadId: string, input: WorkerTaskInput): Promise<TaskId<WorkerTaskResult>> {
		const parent = await this.conversationFor(threadId);
		return await parent.commit(
			(tx) =>
				tx.createTask(WorkerTask, input, {
					ownership: { kind: "conversation" },
					// The only ownership that may be background, and the reason a dispatch returns at once.
					background: true,
				}),
			this.context,
		);
	}

	async waitWorker(anchorId: TaskId<WorkerTaskResult>): Promise<TaskOutcome<WorkerTaskResult>> {
		const settled = await this.harness.waitForTask(anchorId, this.context);
		return settled.state.outcome;
	}

	async stopWorker(anchorId: TaskId): Promise<void> {
		await this.harness.abortTask(anchorId, this.context).catch(() => {});
	}

	async workerConversationOf(anchorId: TaskId): Promise<ConversationId | undefined> {
		const record = await this.harness.getTask(anchorId, this.context);
		return record === undefined ? undefined : workerConversationOf(record);
	}

	async steerWorker(anchorId: TaskId, text: string): Promise<boolean> {
		const id = await this.workerConversationOf(anchorId);
		if (id === undefined) return false;
		const conversation = await this.harness.conversation(id, this.context);
		if (conversation === undefined) return false;
		await conversation.submit({ type: "input", content: text }, this.context).catch(() => undefined);
		return true;
	}

	async markEventFor(anchorId: TaskId, eventId: string, threadId: string): Promise<void> {
		const id = await this.workerConversationOf(anchorId);
		if (id === undefined) return;
		const conversation = await this.harness.conversation(id, this.context);
		if (conversation === undefined) return;
		await conversation.commit(async (tx) => {
			const doc = await tx.doc(EventDoc, id);
			doc.eventId = eventId;
			doc.threadId = threadId;
		}, this.context);
	}

	async answerOf(conversationId: ConversationId): Promise<string> {
		const conversation = await this.harness.conversation(conversationId, this.context);
		return conversation === undefined ? "" : await this.lastWords(conversation);
	}

	async dispose(): Promise<void> {
		if (this.closed) return;
		this.closed = true;
		await this.harness.close(this.context);
	}

	private async busy(conversation: Conversation): Promise<boolean> {
		const live = await this.harness.snapshot(LiveDoc, conversation.id, this.context);
		return live?.run !== undefined;
	}

	/** The Thread's conversation, created on first use with the agent this layer was opened with. */
	private async conversationFor(threadId: string): Promise<Conversation> {
		const known = this.links.get(threadId);
		if (known !== undefined) {
			const found = await this.harness.conversation(known, this.context);
			if (found !== undefined) return found;
		}
		const created = await this.harness.createConversation(
			{
				ownership: { kind: "ownerless" },
				agent: {
					model: this.options.model,
					...(this.options.maxTurns === undefined ? {} : { maxTurns: this.options.maxTurns }),
					...(this.options.instructions === undefined ? {} : { instructions: this.options.instructions }),
				},
			},
			this.context,
		);
		this.links.set(threadId, created.id);
		return created;
	}

	/** The last assistant entry the transcript holds, for a run that ended without an answer. */
	private async lastWords(conversation: Conversation): Promise<string> {
		const page = await conversation.entries({ order: "descending" }, 20, undefined, this.context);
		for (const entry of page.items) {
			const text = textOf(entry);
			if (text !== "") return text;
		}
		return "";
	}
}

/** The text of a committed entry, whether it is a typed assistant entry or a record read back. */
function textOf(entry: unknown): string {
	const message = (entry as { model?: unknown[] } | null)?.model?.[0] as { content?: unknown } | undefined;
	const content = message?.content;
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.map((block) => {
			const item = block as { type?: unknown; text?: unknown };
			return item.type === "text" && typeof item.text === "string" ? item.text : "";
		})
		.join("");
}
