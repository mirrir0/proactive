/**
 * Every event and every Worker conclusion arrives here, one turn at a time. It never executes
 * a task and never writes raw text: it answers through `respond_<channel>` and dispatches
 * through `dispatch_task`.
 */

import {
	defineTool,
	type AgentToolResult,
	type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { RouterStatus, SuperAgentConfig, Task, TaskStatus, Trigger, WorkerInfo } from "./types.ts";
import type { Channel, ChannelEvent, ReplyContext, ReplyRecorder } from "./channels/types.ts";
import { ContextManager, createRecallTool } from "./context.ts";
import { ThreadManager } from "./thread.ts";
import type { HandStatus } from "./hands/protocol.ts";
import type { McpCatalogEntry } from "./mcp-catalog.ts";
import type { McpConfig } from "./mcp.ts";
import type { MirStore } from "./store.ts";
import { metrics, log } from "./telemetry.ts";
import { redactSecrets } from "./security.ts";
import type { RunSeam } from "./run.ts";
import { taskMessage } from "./task-message.ts";
import { WORKER_INVARIANTS, WORKER_PROMPT, type WorkerTaskResult } from "./worker-task.ts";
import type { WorkerControls } from "./worker-tools.ts";
import type { ModelRef, TaskId, TaskOutcome } from "@earendil-works/pi-durable";
import { skillCatalogue, useSkillTool } from "./skills.ts";
import { JOURNAL_MAX_CHARS, type Journal } from "./journal.ts";
import { cardUriFor } from "./mcp-app/card.ts";
import type { ScratchpadRow } from "./store.ts";
import { newThreadId, type NewThreadEntry, type ThreadEntry, type ThreadLog } from "./threadlog.ts";

/** Long enough for a paragraph, short enough that a watcher sees the work move. */
const DELTA_FLUSH_MS = 750;

export interface RouterControl {
	abort(workerId: string, reason?: string): boolean;
	isConnected(workerId: string): boolean;
}

export interface RouterDependencies {
	config: SuperAgentConfig;
	context: ContextManager;
	threads: ThreadManager;
	channels: Channel[];

	store: MirStore;
	onTurnComplete: () => void;
	getMcpCatalog?: () => McpCatalogEntry[];

	/** Where a hand keeps its files, when the client told us and the hand did not. */
	handRoots?: (endpointId: string) => string | undefined;
	/** The run layer, made with the tools this Router owns, so it closes over them. */
	runs: RunFactory;
	/** What a Worker runs as: the Router's model, or the fast one. The daemon knows the provider. */
	modelRef: (fast: boolean) => ModelRef;
	/** Hands: where execution happens, and the socket a Worker uses to reach it. */
	hands?: { socketPath: string; listHands: () => HandStatus[] };
	/** Served as a config, never as a proxy over the socket (ADR 0006). */
	mcpServers?: { current: () => McpConfig };
	/** Optional, so a test or a minimal deployment runs without one. */
	threadLog?: ThreadLog;
	/** Called with each entry after it is stored, so a watching client sees it live. */
	publishEntry?: (threadId: string, entry: ThreadEntry) => void;
	/** In a git repo, so a post-mortem can read what it believed at the time. */
	journal?: Journal;
}

/** Builds the run layer with the tools this Router owns and the prompt it runs under. */
export type RunFactory = (
	tools: ToolDefinition[],
	instructions: string,
	controls: WorkerControls,
) => Promise<RunSeam>;

export interface TaskInput {
	title: string;
	/** What the task is for: a line for the person, shown on the card and in the thread. */
	description: string;
	/** The brief the Worker is told, when it is more than the description. */
	instructions?: string;
	threadId?: string;
	channelId?: string;
	replyTo?: string;
	id?: string;
	/** Fast task → Worker uses the lightweight model instead of the Router's main model. */
	fast?: boolean;
	/** Pin the task to one hand; omitted = the hub picks the least-loaded capable one. */
	endpointId?: string;
	/** A child's conclusion is its parent's tool result, so it never gets a card of its own. */
	parentTaskId?: string;
}

interface WorkerRecord {
	workerId: string;
	taskId: string;
	status: WorkerInfo["status"];
	threadIds: string[];
	channelId?: string;
	replyTo?: string;
	lastHeartbeat: number;
	progress?: string;
}

/** One unit of Router input. A batch is a slice of these. */
type InboxItem =
	| { kind: "trigger"; trigger: Trigger; attempts: number }
	| {
			kind: "conclusion";
			attempts?: number;
			workerId: string;
			taskId: string;
			text: string;
			channelId?: string;
			replyTo?: string;
			threadId?: string;
			failed?: boolean;
	  }
	| { kind: "worker-exit"; workerId: string; taskId: string; reason: string; attempts?: number }
	| {
			kind: "recovery";
			text: string;
			channelId?: string;
			replyTo?: string;
			threadId?: string;
			attempts?: number;
	  }
	| { kind: "signal"; text: string; attempts?: number };

interface TurnReply {
	channelId: string;
	text: string;
	ctx: ReplyContext;
	at: number;
}

interface TurnState {
	startedAt: number;
	replies: TurnReply[];
	dispatches: string[];
	/** Stops asked for during this turn (the `stop_task` tool counts one). */
	stops: number;
	/** A dispatch into one of them is refused. */
	stoppedThreads: Set<string>;
	/** The run's answer: one entry, so a narrated tool call is not stitched onto it. */
	answer: string;
	/** Why the run ended without an answer, when it did. */
	failure?: string;
	/** The fallback address for a reply that names none. */
	originThreadId?: string;
	/** The channel and event the turn is answering, so a dispatch can answer there too. */
	originChannelId?: string;
	originEventId?: string;
	/** The hand this turn's work belongs on, when the client said which. */
	originHand?: string;
}

/** The key a trigger with no thread gets: the Router answering as itself. */
const SESSION_COLD = "";
/** How many conversations stay warm at once. */

/** The hand a tool result came from, when it came from one. */
function handOfResult(result: unknown): { endpointId: string; op: string } | undefined {
	if (result === null || typeof result !== "object") return undefined;
	const details = (result as { details?: unknown }).details;
	if (details === null || typeof details !== "object") return undefined;
	const endpointId = (details as { endpointId?: unknown }).endpointId;
	if (typeof endpointId !== "string" || endpointId === "") return undefined;
	const op = (details as { op?: unknown }).op;
	return { endpointId, op: typeof op === "string" ? op : "call" };
}

function emptyTurn(
	originThreadId?: string,
	originChannelId?: string,
	originEventId?: string,
	originHand?: string,
): TurnState {
	return {
		startedAt: Date.now(),
		replies: [],
		dispatches: [],
		stops: 0,
		stoppedThreads: new Set<string>(),
		answer: "",
		originThreadId,
		...(originChannelId === undefined ? {} : { originChannelId }),
		...(originEventId === undefined ? {} : { originEventId }),
		...(originHand === undefined ? {} : { originHand }),
	};
}

	/** A cost knob, not a correctness one: a wrong guess spends tokens, not answers. */
function isTrivial(description: string): boolean {
	return (
		description.length <= 240 &&
		!/\b(refactor|migrat|audit|review|debug|implement|investigat|design|rewrite|test suite)\b/i.test(description)
	);
}

	/** What the Router checks, so "named" is a fact about the chat, not a hope about the model. */
function isPlaceholderChatName(name: string | undefined, chatId: string): boolean {
	const trimmed = (name ?? "").trim();
	return trimmed === "" || trimmed === chatId || trimmed.toLowerCase() === "chat";
}

/** How long a derived name may be: a title someone can scan in a list, not a sentence. */
const DERIVED_TITLE_MAX = 48;

	/** The first words of a title the work already has, cut at a word boundary. */
function derivedChatTitle(source: string): string | undefined {
	const flat = source.replace(/\s+/g, " ").trim();
	if (flat === "") return undefined;
	let cut = flat;
	if (cut.length > DERIVED_TITLE_MAX) {
		const at = cut.lastIndexOf(" ", DERIVED_TITLE_MAX);
		cut = cut.slice(0, at > 12 ? at : DERIVED_TITLE_MAX);
	}
	cut = cut.replace(/[\s.,;:!?\-–—]+$/u, "").trim();
	if (cut === "") return undefined;
	return cut[0]!.toUpperCase() + cut.slice(1);
}

/** Small helper so retry backoff does not block the event loop tests use. */
function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms).unref());
}

	/** Larger than the tail: most entries are tool calls, not conversation. */
const CONVERSATION_SCAN = 1200;

/** How much of one line to keep, so a pasted wall of text cannot fill the turn. */
const CONVERSATION_LINE_CHARS = 600;

	/** A budget, not a line count: older than this belongs in the journal, which is read first. */
const CONVERSATION_TAIL_CHARS = 6000;
const CONVERSATION_TAIL_LINES = 120;
/** However tight the budget, a turn always sees this much of the conversation. */
const CONVERSATION_MIN_LINES = 20;

	/** Their raw tool call would be the same fact twice, in machine words. */
const SUPERSEDED_IN_CHAT: ReadonlySet<string> = new Set<string>(["stop_task"]);

/** How many log entries `read_log` will look through. */

/** How many lines of each list a turn reads; the rest is one `scratchpad` call away. */
const SCRATCHPAD_BLOCK_ITEMS = 8;

	/** What was said becomes a line; tool calls, results, hand calls and status become nothing. */
/** The words of an entry, whatever kind it is — what `read_log` searches. */
function entryText(entry: ThreadEntry): string {
	switch (entry.kind) {
		case "text":
			return entry.text;
		case "thinking":
			return entry.text;
		case "tool_call":
			return `${entry.toolName} ${entry.args === undefined ? "" : JSON.stringify(entry.args)}`;
		case "tool_result":
			return entry.result === undefined ? "" : JSON.stringify(entry.result);
		case "hand":
			return `${entry.op} on ${entry.endpointId} — ${entry.ok ? "ok" : "failed"}`;
		case "status":
			return entry.note ?? "";
		case "stop":
			return entry.note ?? "";
		case "title":
			return entry.title;
		case "app":
			// The view is the entry; its data is for the view, not for a search.
			return "";
	}
}

function conversationLine(entry: ThreadEntry): string | undefined {
	switch (entry.kind) {
		case "text": {
			const said = entry.text.replace(/\s+/g, " ").trim();
			if (said === "") return undefined;
			const clipped = said.length > CONVERSATION_LINE_CHARS ? `${said.slice(0, CONVERSATION_LINE_CHARS)}…` : said;
			return entry.role === "user" ? `them: ${clipped}` : `you said: ${clipped}`;
		}
		case "status": {
			const note = entry.note ?? "";
			if (!note.startsWith("dispatched: ")) return undefined;
			return `· dispatched ${note.slice("dispatched: ".length)}`;
		}
		case "stop":
			return `· the person stopped it${entry.note === undefined ? "" : `: ${entry.note}`}`;
		case "title":
			return `· the chat was named "${entry.title}"`;
		case "app": {
			// Work started, said as the person would: what it is, and where it runs
			// when that matters. The card itself is the client's business.
			const title = typeof entry.data.title === "string" ? entry.data.title : undefined;
			const endpoint = typeof entry.data.endpointId === "string" ? entry.data.endpointId : undefined;
			const state = typeof entry.data.status === "string" ? entry.data.status : undefined;
			if (title === undefined) return undefined;
			const where = endpoint === undefined ? "" : ` on ${endpoint}`;
			return state === "done" || state === "failed" || state === "stopped"
				? `· "${title}" ${state}${where}`
				: `· started "${title}"${where}`;
		}
		// A hand call is how the answer was found, like a tool call: the person
		// never saw it, and the conclusion already says whether it worked.
		default:
			return undefined;
	}
}

	/** Their words are conversation, so they belong in the turn's window. */
const PERSON_CHANNELS: ReadonlySet<string> = new Set<string>(["anomalous", "terminal"]);

	/** In the system prompt, not the turn's message: a rule that must never be optional cannot compete for attention. */
	/** Replaces pi's coding-agent preamble, which describes a program with a working directory. */
export const ROUTER_PROMPT = [
	"You are one person's assistant, in a chat with them.",
	"You have no filesystem, no shell and no working directory: nothing here can read or run anything. What you have is a set of hands — machines with a folder, a policy and a name — and Workers, which use them.",
	"You reply, or you dispatch work. There is nothing else you can do, and that is the design.",
].join("\n");

export const ROUTER_INVARIANTS: readonly string[] = [
	"Never mention the machinery: no \"worker\", \"subagent\", \"agent\", \"hand\", \"tool\", \"task\" or \"thread\", and never describe a dispatch (\"spinning up\", \"sending this to\", \"the Worker will\"). They asked one assistant for something: answer in the first person and about the work, never about the apparatus.",
	"Write like a person talking to a person: their language, no headings, no \"Done.\", no \"Task complete.\", no \"I will now…\", and never restate the question.",
	"Never promise to come back: no \"I'll report back\", \"I'll let you know\", \"I'll update you\". The answer simply arrives — saying you will send it is a line about the conversation instead of a line about the work.",
	"Never name a path you were not given. You have no filesystem: the working directory you can see is the brain's own, and it is not the person's folder. `list_hands` says where the work will run; put its `roots` in the brief when the Worker needs a place — a path you invent sends the Worker to the wrong folder and its answer will say so, confidently.",
	"When you name a hand to `dispatch_task`, use the name `list_hands` printed — or leave `endpoint` out and let the hub choose. An identifier you were not shown is not a hand, and a dispatch to one runs with no files at all.",
];

/**
 * Every tool a Router has, except the response tool each Channel adds as `respond_<channelId>`.
 *
 * Declared here so a test can hold the built surface and the skills to one list: a skill that
 * names a tool the Router does not have produces a failed call and a wasted turn.
 */
export const ROUTER_TOOL_NAMES = [
	"use_skill",
	"journal",
	"scratchpad",
	"read_log",
	"dispatch_task",
	"stop_task",
	"list_workers",
	"list_tasks",
	"list_hands",
	"chat_title",
	"recall",
] as const;

export class RouterLayer {
	/** A shared session let one chat's context surface in another's answer. Capped, or it is a leak. */
	/** The run layer: one conversation per Thread, owned by the Harness. Opened by the first turn. */
	private runs: RunSeam | null = null;
	private runsFactory!: () => Promise<RunSeam>;
	private readonly deps: RouterDependencies;
	private readonly config: SuperAgentConfig;
	private readonly tasks = new Map<string, Task>();
	/** Each running Worker's anchor task: the durable thing that owns its conversation (ADR 0008). */
	private readonly anchors = new Map<string, TaskId<WorkerTaskResult>>();
	/** The threads a Worker's words belong in, which its conversation cannot know. */
	private readonly workerThreads = new Map<string, string[]>();
	private readonly dispatchQueue: Array<{ taskId: string; input: TaskInput }> = [];
	/** The Worker's system prompt, built once: nothing in it varies per task. */
	private workerPrompt: string | null = null;
	/** Each conversation's journal, as last read or written: the turn reads it synchronously. */
	private readonly journalCache = new Map<string, string>();
	private readonly inbox: InboxItem[] = [];
	private turn: TurnState = emptyTurn();
	/** A reply is the end of a turn; the model does not know that, so the loop is ended here. */
	private drainTimer: NodeJS.Timeout | null = null;
	private draining = false;
	private disposed = false;
	private lastTurnAt = 0;
	private turnInFlightSince = 0;
	private turnCount = 0;

	private readonly recorder: ReplyRecorder = {
		record: (channelId, text, ctx) => {
			// The refusal is the reply tool's, from the run's committed state (`run-tools.ts`): a
			// second home for the rule is a second rule. Reaching here means the call was allowed.
			this.turn.replies.push({ channelId, text, ctx, at: Date.now() });
			metrics.counter("mir_router_replies_total", 1, { channel: channelId });
// The product's channel writes into the thread itself; logging it here too would post it twice.
			if (channelId !== "anomalous") {
				// A reply that names no thread belongs to the one the turn is answering.
				this.record(ctx.threadId ?? this.turn.originThreadId, { kind: "text", role: "assistant", text });
			}
			return { ok: true };
		},
	};

	/** The chat draws what the assistant did from its thread, not from prose. */
	/** `dispatch_task` and `stop_task` already leave an entry of their own, so they are not drawn again. */
	private recordTurnTool(call: { id: string; name: string; args: unknown }): void {
		if (SUPERSEDED_IN_CHAT.has(call.name) && this.turnInChat()) return;
		this.record(this.turn.originThreadId, {
			kind: "tool_call",
			toolCallId: call.id,
			toolName: call.name,
			args: call.args,
		});
	}

	/** What that call answered, on the same thread. */
	private recordTurnToolResult(callId: string, result: unknown, isError = false, toolName?: string): void {
		if (toolName !== undefined && SUPERSEDED_IN_CHAT.has(toolName) && this.turnInChat()) return;
		this.record(this.turn.originThreadId, { kind: "tool_result", toolCallId: callId, isError, result });
	}

	/** Whether this turn is answering a chat — a thread a person is reading. */
	private turnInChat(): boolean {
		const threadId = this.turn.originThreadId;
		return threadId !== undefined && this.deps.threadLog?.chatOf(threadId) !== undefined;
	}

	/** Append to a thread's log and tell whoever is watching. Absent log = no-op. */
	/** Created on first use and remembered, so a retry writes to the same one. */
	private workThreadFor(task: Task): string | undefined {
		if (task.workThreadId !== undefined) return task.workThreadId;
		const threadLog = this.deps.threadLog;
		if (threadLog === undefined) return task.threadId;
		// A thread that is not a chat's is already the work's own: nothing to separate.
		// Only a chat has a person reading it, and only a chat needs the split.
		if (task.threadId === undefined || threadLog.chatOf(task.threadId) === undefined) return task.threadId;
		const id = newThreadId();
		try {
			threadLog.ensureThread(id, `work: ${task.title}`, "work");
		} catch (err) {
			log.warn("could not create a work thread", { task: task.id, error: (err as Error).message });
			return undefined;
		}
		task.workThreadId = id;
		this.deps.store.upsertTask(task);
		return id;
	}

	/** Say the thread is being worked on — once, not once per turn. */
	private markThreadRunning(threadId: string | undefined): void {
		if (threadId === undefined || threadId === "") return;
		const threadLog = this.deps.threadLog;
		if (threadLog === undefined) return;
		if (threadLog.status(threadId) === "running") return;
		this.record(threadId, { kind: "status", status: "running" });
	}

	/** A dispatched turn leaves the state to the work, which settles it when the last task ends. */
	private settleThreadStatus(threadId: string | undefined): void {
		if (threadId === undefined || threadId === "") return;
		const threadLog = this.deps.threadLog;
		if (threadLog === undefined) return;
		if (this.turn.stoppedThreads.has(threadId)) return;
		const outstanding = [...this.tasks.values()].some(
			(task) =>
				task.threadId === threadId &&
				(task.status === "running" || task.status === "queued" || task.status === "blocked"),
		);
		if (outstanding) return;
		const status = threadLog.status(threadId);
		if (status === "idle" || status === "done" || status === "failed" || status === "stopped") return;
		this.record(threadId, { kind: "status", status: "idle" });
	}

	private record(threadId: string | undefined, entry: NewThreadEntry): void {
		const threadLog = this.deps.threadLog;
		if (threadLog === undefined || threadId === undefined || threadId === "") return;
		try {
			// A status entry moves the thread's own state as well as the log, so the
			// column a list reads and the entries a panel reads cannot disagree.
			const stored =
				entry.kind === "status" ? threadLog.setStatus(threadId, entry.status, entry.note) : threadLog.append(threadId, entry);
			this.deps.publishEntry?.(threadId, stored);
		} catch (err) {
			// A log failure must never cost the turn: the reply is already delivered.
			log.warn("thread log append failed", { thread: threadId, kind: entry.kind, error: (err as Error).message });
		}
	}

	private constructor(deps: RouterDependencies) {
		this.deps = deps;
		this.config = deps.config;
	}

	static async create(deps: RouterDependencies): Promise<RouterLayer> {
		const router = new RouterLayer(deps);
		const customTools = router.buildTools();
		// The prompt is the run's instructions: skills are read by `use_skill` from disk, so
		// there is no loader and no session to configure, and no cwd to name.
		// Invariants last: they are what must hold on every turn, and a skill may not restate them.
		const systemPrompt = [ROUTER_PROMPT, await skillCatalogue("router"), ...ROUTER_INVARIANTS]
			.filter((part) => part !== "")
			.join("\n\n");
		// Opened by the first turn, not here: a brain started and never spoken to holds no model
		// context and no storage handle at all.
		router.runsFactory = () => deps.runs(customTools, systemPrompt, router.workerControls);
		router.restore();
		return router;
	}

	// ----- Tools the Router uses to act -----

	private buildTools(): ToolDefinition[] {
		return [
			useSkillTool("router"),
			this.buildJournalTool(),
			this.buildScratchpadTool(),
			this.buildReadLogTool(),
			// The turn's own context is the default address: a reply belongs to the
			// conversation it answers, and only the turn knows which one that is.
			...this.deps.channels.map((c) =>
				c.responseTool(this.recorder, () => ({
					...(this.turn.originThreadId === undefined ? {} : { threadId: this.turn.originThreadId }),
					...(this.turn.originEventId === undefined ? {} : { eventId: this.turn.originEventId }),
				})),
			),
			this.buildDispatchTool(),
			this.buildStopTaskTool(),
			this.buildListWorkersTool(),
			this.buildListTasksTool(),
			this.buildListHandsTool(),
			this.buildChatTitleTool(),
			createRecallTool(this.deps.context),
		];
	}

	private buildDispatchTool(): ToolDefinition {
		const router = this;
		return defineTool({
			name: "dispatch_task",
			label: "Dispatch task to a Worker",
			description: [
				"The only way work gets done: one job, in an isolated background process.",
				"The `dispatch` skill says when this is the right call rather than a reply — read it if you have not. Anything about their repo, their files, their machine, their accounts or their services is a dispatch.",
				"The Worker reports a conclusion back to you, which arrives as a new turn. This call returns immediately, and you do not announce it: the conversation shows what started.",
			].join("\n"),
			parameters: Type.Object({
				title: Type.String({ description: "Short task title: what this is, in a few words." }),
				description: Type.String({
					description:
						"What this is for, in one sentence, as you would say it to the person: the card and the thread show this, and it is all they read.",
				}),
				instructions: Type.Optional(
					Type.String({
						description:
							"The brief the Worker is told: paths, constraints, what a good answer looks like. Write it for an agent doing the work, not for the person reading the card. Omit when the description already says everything.",
					}),
				),
// No address: a model offered one fills it in with an id it read in its own prompt.
				channel: Type.Optional(Type.String({ description: "Channel id the task originated from." })),
				endpoint: Type.Optional(
					Type.String({
						description:
							"Hand (execution environment) id to run on. Omit to let the hub pick the least-loaded capable hand. Call list_hands to see them.",
					}),
				),
			}),
			async execute(callId, params): Promise<AgentToolResult<any>> {
				// The call is in the conversation's log before the task exists, so a
				// display shows the card (and its spinner) from the first instant.
				router.recordTurnTool({
					id: callId,
					name: "dispatch_task",
					args: {
						title: params.title,
						description: params.description,
						...(params.instructions === undefined ? {} : { instructions: params.instructions }),
						...(params.endpoint === undefined ? {} : { endpoint: params.endpoint }),
					},
				});
// A name that resolves to nothing is refused here, not turned into a handless task.
				const requested = params.endpoint === undefined ? undefined : router.resolveHand(params.endpoint);
				if (params.endpoint !== undefined && requested === undefined) {
					const choices = router.handChoices();
					router.recordTurnToolResult(callId, { error: "no such hand" }, true, "dispatch_task");
					return {
						content: [
							{
								type: "text",
								text: `there is no hand called “${params.endpoint}”. ${choices}. Omit \`endpoint\` to let the hub choose, or name one of those.`,
							},
						],
						details: { error: "no such hand" },
						isError: true,
					};
				}
				const pinned = params.endpoint === undefined
					? (router.turn.originHand === undefined ? undefined : router.resolveHand(router.turn.originHand))
					: requested;
				try {
					const task = await router.dispatchTask({
						title: params.title,
						description: params.description,
// Always the turn's: it is the only thread the Router can be sure of.
						threadId: router.turn.originThreadId,
						channelId: params.channel ?? router.turn.originChannelId,
						replyTo: router.turn.originEventId,
						fast: isTrivial(params.description),
// The client's pin wins over the hub's least-loaded guess.
						endpointId: pinned,
					});
					router.turn.dispatches.push(task.id);
					// The card reads `details.threadId`: the task's own thread, which is
					// where its work is written and what a click opens.
					router.recordTurnToolResult(
						callId,
						{
							details: {
								taskId: task.id,
								workerId: task.workerId,
								status: task.status,
								// The thread the work is written in — not the one that asked for it.
								threadId: task.workThreadId ?? task.threadId,
							},
						},
						false,
						"dispatch_task",
					);
					return {
						content: [
							{
								type: "text",
								text:
									task.status === "queued"
										? `task ${task.id} queued (worker capacity full; it starts when a slot frees)`
										: `dispatched task ${task.id} (worker ${task.workerId})`,
							},
						],
						details: { taskId: task.id, workerId: task.workerId, status: task.status },
					};
				} catch (err) {
					router.recordTurnToolResult(callId, { error: (err as Error).message }, true, "dispatch_task");
					return {
						content: [{ type: "text", text: `dispatch failed: ${(err as Error).message}` }],
						details: { error: (err as Error).message },
						isError: true,
					};
				}
			},
		});
	}

	/** A dispatch writes its own `outstanding` line, so the list cannot drift by forgetting. */
	addScratchpadItem(input: {
		kind: "outstanding" | "planned";
		text: string;
		threadId?: string;
		taskId?: string;
	}): ScratchpadRow {
		const now = Date.now();
		const item: ScratchpadRow = {
			id: `pad-${crypto.randomUUID().slice(0, 8)}`,
			kind: input.kind,
			text: input.text,
			...(input.threadId === undefined ? {} : { threadId: input.threadId }),
			...(input.taskId === undefined ? {} : { taskId: input.taskId }),
			status: "open",
			createdAt: now,
			updatedAt: now,
		};
		this.deps.store.putScratchpadItem(item);
		this.writeScratchpadCopy();
		return item;
	}

	/** On each transition a person would see, never on progress; the card is rewritten in place. */
	private recordCard(threadId: string | undefined, taskId: string): void {
		if (threadId === undefined || threadId === "") return;
		const task = this.tasks.get(taskId);
		if (task === undefined) return;
		const data: Record<string, unknown> = {
			taskId: task.id,
			title: task.title,
			description: task.description,
			status: task.status,
			...(task.endpointId === undefined ? {} : { endpointId: task.endpointId }),
			// Where the work is written. A card that names only its task id leaves the
			// client to guess, and the nearest thread to guess is the one it is drawn in.
			...(task.workThreadId === undefined ? {} : { threadId: task.workThreadId }),
			...(task.result === undefined ? {} : { result: task.result }),
			...(task.error === undefined ? {} : { error: task.error }),
			createdAt: task.createdAt,
		};
// One card per task per thread: a second pointer is a second card on screen.
		const existing = this.deps.threadLog
			?.entries(threadId)
			.filter((entry) => entry.kind === "app" && entry.uri === cardUriFor(task.id))
			.at(-1);
		if (existing !== undefined) {
			this.deps.store.updateThreadEntryPayload(threadId, existing.seq, {
				server: "mir",
				uri: cardUriFor(task.id),
				data,
			});
			// A client already showing this card is told the new state, at the sequence
			// it already has: an update, not a second card.
			this.deps.publishEntry?.(threadId, { ...existing, data } as never);
			return;
		}
		this.record(threadId, { kind: "app", server: "mir", uri: cardUriFor(task.id), data });
	}

	/** Close a line: done, or dropped when it stopped being worth doing. */
	closeScratchpadItem(id: string, status: "done" | "dropped"): void {
		const existing = this.deps.store.getScratchpadItem(id);
		if (existing === undefined) return;
		this.deps.store.putScratchpadItem({ ...existing, status, updatedAt: Date.now() });
		this.writeScratchpadCopy();
	}

	/** Close whatever line a task was tracking, when the task ends. */
	private closeScratchpadForTask(taskId: string, status: "done" | "dropped"): void {
		const line = this.deps.store.listScratchpad().find((item) => item.taskId === taskId && item.status === "open");
		if (line !== undefined) this.closeScratchpadItem(line.id, status);
	}

	/** The list is the store's; the file is the record. */
	writeScratchpadCopy(): void {
		const journal = this.deps.journal;
		if (journal === undefined) return;
		const items = this.deps.store.listScratchpad();
		const open = items.filter((item) => item.status === "open");
		const outstanding = open.filter((item) => item.kind === "outstanding");
		const planned = open.filter((item) => item.kind === "planned");
		const closed = items.filter((item) => item.status !== "open").slice(-10);
		const lines = [
			"# The Router's scratchpad",
			"",
			"## Outstanding",
			...(outstanding.length === 0 ? ["_nothing in flight_"] : outstanding.map((item) => `- [${item.id}] ${item.text}`)),
			"",
			"## Planned",
			...(planned.length === 0 ? ["_nothing planned_"] : planned.map((item) => `- [${item.id}] ${item.text}`)),
			...(closed.length === 0
				? []
				: ["", "## Recently closed", ...closed.map((item) => `- [${item.status}] ${item.text}`)]),
		];
		void journal
			.writeScratchpad(lines.join("\n"), `${outstanding.length} outstanding, ${planned.length} planned`)
			.catch((err: unknown) => log.warn("scratchpad: could not write the copy", { error: (err as Error).message }));
	}

	/** The scratchpad, as a turn reads it. */
	private scratchpadBlock(): string {
		const open = this.deps.store.listScratchpad().filter((item) => item.status === "open");
		if (open.length === 0) return "";
		const outstanding = open.filter((item) => item.kind === "outstanding");
		const planned = open.filter((item) => item.kind === "planned");
		const shown = (items: ScratchpadRow[], cap: number): string[] => {
			const kept = items.slice(0, cap);
			const lines = kept.map((item) => `- [${item.id}] ${item.text}`);
			if (items.length > kept.length) lines.push(`- (… and ${items.length - kept.length} more)`);
			return lines;
		};
		return [
			"=== Your scratchpad (every conversation) ===",
			"Work already in flight, and what you meant to do. A new request may belong to one of these.",
			...(outstanding.length === 0 ? [] : ["outstanding:", ...shown(outstanding, SCRATCHPAD_BLOCK_ITEMS)]),
			...(planned.length === 0 ? [] : ["planned:", ...shown(planned, SCRATCHPAD_BLOCK_ITEMS)]),
			"",
		].join("\n");
	}

	/** A failed read leaves the cached copy: being a turn stale beats losing it. */
	private async loadJournal(): Promise<void> {
		const journal = this.deps.journal;
		const threadId = this.turn.originThreadId;
		if (journal === undefined || threadId === undefined) return;
		try {
			this.journalCache.set(threadId, await journal.read(threadId));
		} catch (err) {
			log.warn("journal: could not be read", { thread: threadId, error: (err as Error).message });
		}
	}

	/** The journal, as a turn reads it — first, because it is the summary. */
	private journalBlock(): string {
		const journal = this.deps.journal;
		const threadId = this.turn.originThreadId;
		if (journal === undefined || threadId === undefined) return "";
		const text = this.journalCache.get(threadId) ?? "";
		if (text === "") {
			return [
				"=== Your journal for this conversation ===",
				"Empty. When something would be expensive to lose — a decision, a path, an id, an answer — write it with `journal`. It is what this conversation remembers when the lines below fall out of view.",
				"",
			].join("\n");
		}
		return ["=== Your journal for this conversation ===", text, ""].join("\n");
	}

	/** Replaced, not appended: a journal that only grows is a log, and the log exists. Over the cap the write is refused. */
	private buildJournalTool(): ToolDefinition {
		const router = this;
		return defineTool({
			name: "journal",
			label: "Read or rewrite this conversation's journal",
			description: [
				"Your note to yourself about this conversation: what it is, what was decided, what is still open, and the pointers that make the rest findable.",
				"Call it with no argument to read it. Call it with `note` to replace it — a rewrite, not an append, and the whole note each time.",
				"Write it when something would be expensive to lose: a decision, a path, an id, an answer to a question you asked. Not narration — the log has that.",
			].join("\n"),
			parameters: Type.Object({
				note: Type.Optional(
					Type.String({
						description: "The whole journal, rewritten. Omit to read it.",
					}),
				),
			}),
			exposure: "direct",
			async execute(_id: string, params: { note?: string }) {
				const threadId = router.turn.originThreadId ?? "";
				const journal = router.deps.journal;
				if (journal === undefined || threadId === "") {
					return {
						content: [{ type: "text" as const, text: "this conversation has no journal" }],
						details: { ok: false, chars: 0 },
					};
				}
				if (params.note === undefined) {
					const current = await journal.read(threadId);
					return {
						content: [
							{
								type: "text" as const,
								text: current === "" ? "empty — nothing written for this conversation yet" : current,
							},
						],
						details: { ok: true, chars: current.length },
					};
				}
				const written = await journal.write({
					threadId,
					text: params.note,
					...(router.deps.threadLog?.name(threadId) === undefined
						? {}
						: { label: router.deps.threadLog.name(threadId) }),
				});
				if (!written.ok) {
					return {
						content: [{ type: "text" as const, text: written.reason }],
						details: { ok: false, chars: params.note.length },
						isError: true,
					};
				}
				metrics.counter("mir_journal_writes_total");
				router.journalCache.set(threadId, params.note.trim());
				router.record(threadId, {
					kind: "status",
					status: "running",
					note: `journal written (${written.chars} chars)`,
				});
				return {
					content: [{ type: "text" as const, text: `journal written (${written.chars}/${JOURNAL_MAX_CHARS} chars)` }],
					details: { ok: true, chars: written.chars },
				};
			},
		});
	}

	/** `outstanding` is work in flight; `planned` is what it means to do. A dispatch adds the first, a conclusion closes it. */
	private buildScratchpadTool(): ToolDefinition {
		const router = this;
		return defineTool({
			name: "scratchpad",
			label: "The Router's outstanding and planned work",
			description: [
				"Your lists, shared across every conversation: what is in flight (`outstanding`) and what you mean to do (`planned`).",
				"Use it to tie a new request back to work already running — the answer to \"did we already look at that\" is here, not in this chat's history.",
				"`list` shows both. `add` takes kind and text. `done`/`drop` close one by id. `update` rewrites one.",
			].join("\n"),
			parameters: Type.Object({
				op: Type.Union([
					Type.Literal("list"),
					Type.Literal("add"),
					Type.Literal("update"),
					Type.Literal("done"),
					Type.Literal("drop"),
				]),
				kind: Type.Optional(Type.Union([Type.Literal("outstanding"), Type.Literal("planned")])),
				text: Type.Optional(Type.String({ description: "The line, in a few words." })),
				id: Type.Optional(Type.String({ description: "The item id, from `list`." })),
			}),
			exposure: "direct",
			async execute(_id: string, params: { op: string; kind?: "outstanding" | "planned"; text?: string; id?: string }) {
				const store = router.deps.store;
				const threadId = router.turn.originThreadId;
				switch (params.op) {
					case "add": {
						if (params.text === undefined || params.text.trim() === "") {
							return { content: [{ type: "text" as const, text: "add needs text" }], details: { ok: false, id: "" } };
						}
						const item = router.addScratchpadItem({
							kind: params.kind ?? "planned",
							text: params.text.trim(),
							...(threadId === undefined ? {} : { threadId }),
						});
						return {
							content: [{ type: "text" as const, text: `added ${item.id} (${item.kind}): ${item.text}` }],
							details: { ok: true, id: item.id },
						};
					}
					case "update": {
						const existing = params.id === undefined ? undefined : store.getScratchpadItem(params.id);
						if (existing === undefined) {
							return { content: [{ type: "text" as const, text: "no item with that id" }], details: { ok: false, id: params.id ?? "" } };
						}
						const next: ScratchpadRow = {
							...existing,
							...(params.kind === undefined ? {} : { kind: params.kind }),
							...(params.text === undefined ? {} : { text: params.text.trim() }),
							updatedAt: Date.now(),
						};
						store.putScratchpadItem(next);
						router.writeScratchpadCopy();
						return {
							content: [{ type: "text" as const, text: `updated ${next.id}: ${next.text}` }],
							details: { ok: true, id: next.id },
						};
					}
					case "done":
					case "drop": {
						const existing = params.id === undefined ? undefined : store.getScratchpadItem(params.id);
						if (existing === undefined) {
							return { content: [{ type: "text" as const, text: "no item with that id" }], details: { ok: false, id: params.id ?? "" } };
						}
						router.closeScratchpadItem(existing.id, params.op === "done" ? "done" : "dropped");
						return {
							content: [{ type: "text" as const, text: `${params.op === "done" ? "done" : "dropped"} ${existing.id}` }],
							details: { ok: true, id: existing.id },
						};
					}
					default: {
						const items = store.listScratchpad().filter((item) => item.status === "open");
						return {
							content: [
								{
									type: "text" as const,
									text: items.length === 0 ? "nothing on the scratchpad" : items.map((item) => `${item.id} [${item.kind}] ${item.text}`).join("\n"),
								},
							],
							details: { ok: true, id: "" },
						};
					}
				}
			},
		});
	}

	/** If the journal and the log disagree, the log is right. */
	private buildReadLogTool(): ToolDefinition {
		const router = this;
		return defineTool({
			name: "read_log",
			label: "Read a thread's log",
			description: [
				"Read entries from a thread's log — this conversation, or a task's thread — newest last.",
				"Use it when the answer is further back than this turn's window, or when you need what a Worker actually saw rather than its conclusion.",
				"`query` searches entry text; `kinds` narrows to text / tool_call / tool_result / status / stop.",
			].join("\n"),
			parameters: Type.Object({
				thread: Type.Optional(Type.String({ description: "Thread id; defaults to this conversation." })),
				query: Type.Optional(Type.String({ description: "Only entries whose text contains this." })),
				kinds: Type.Optional(Type.String({ description: "Comma-separated kinds to include." })),
				limit: Type.Optional(Type.Number({ description: "How many entries to return (default 60, max 400)." })),
			}),
			exposure: "direct",
			async execute(_id: string, params: { thread?: string; query?: string; kinds?: string; limit?: number }) {
				const threadLog = router.deps.threadLog;
				const threadId = params.thread ?? router.turn.originThreadId;
				if (threadLog === undefined || threadId === undefined) {
					return { content: [{ type: "text" as const, text: "there is no log for that" }], details: { ok: false, entries: 0 } };
				}
				const limit = Math.max(1, Math.min(400, Math.round(params.limit ?? 60)));
				const kinds = params.kinds === undefined ? undefined : new Set(params.kinds.split(",").map((kind) => kind.trim()));
				const query = params.query?.toLowerCase();
// The filter runs in SQL, so a question about the end of a log does not read the whole of it.
				const found = threadLog.search(threadId, {
					...(kinds === undefined ? {} : { kinds: [...kinds] }),
					...(query === undefined ? {} : { like: query }),
					limit,
					...(query === undefined
						? {}
						: { match: (entry: ThreadEntry) => entryText(entry).toLowerCase().includes(query) }),
				});
				const kept = found.entries;
				if (kept.length === 0) {
					return { content: [{ type: "text" as const, text: "no entries matched" }], details: { ok: true, entries: 0 } };
				}
				const lines = kept.map((entry) => {
					const said = entryText(entry);
					const clipped = said.length > CONVERSATION_LINE_CHARS ? `${said.slice(0, CONVERSATION_LINE_CHARS)}…` : said;
					return `[${entry.seq}] ${entry.kind === "text" ? `${entry.role}: ` : ""}${clipped}`;
				});
				return {
					content: [
						{
							type: "text" as const,
							text: [
								`=== ${threadId} (${kept.length} of ${found.total} matching) ===`,
								...lines,
							].join("\n"),
						},
					],
					details: { ok: true, entries: kept.length },
				};
			},
		});
	}

	/** From the hand's own policy, never a naming convention: only the host knows what a root is. */
	/** A name is what a person says; an id is what the wire uses. Neither resolving is a refusal. */
	resolveHand(word: string): string | undefined {
		const wanted = word.trim().toLowerCase();
		if (wanted === "") return undefined;
		const hands = this.deps.hands?.listHands() ?? [];
		const exact = hands.find((hand) => hand.endpointId.toLowerCase() === wanted);
		if (exact !== undefined) return exact.endpointId;
		return hands.find((hand) => (hand.name ?? "").toLowerCase() === wanted)?.endpointId;
	}

	/** The hands a dispatch may name, for a refusal that tells the model what it can say. */
	private handChoices(): string {
		const hands = this.deps.hands?.listHands() ?? [];
		if (hands.length === 0) return "no hands are connected";
		return hands.map((hand) => `“${hand.name}”${hand.connected ? "" : " (offline)"}`).join(", ");
	}

	/** A hand as the brain describes it: the hub's status plus the roots the client named. */
	private handFor(endpointId: string) {
		const hand = this.deps.hands?.listHands().find((candidate) => candidate.endpointId === endpointId);
		if (hand === undefined) return undefined;
		const roots = hand.policy.roots.length > 0 ? hand.policy.roots : this.deps.handRoots?.(endpointId) === undefined
			? []
			: [this.deps.handRoots(endpointId)!];
		return { ...hand, policy: { ...hand.policy, roots } };
	}

	private handRootFor(endpointId: string | undefined): string | undefined {
		if (endpointId === undefined) return undefined;
// A remote hand reports no roots; the host's word is the answer the brief needs.
		return this.handFor(endpointId)?.policy.roots[0];
	}

	/** What the person calls that hand, when the hand says. */
	private handNameFor(endpointId: string | undefined): string | undefined {
		if (endpointId === undefined) return undefined;
		const hand = this.deps.hands?.listHands().find((candidate) => candidate.endpointId === endpointId);
		const name = hand?.name;
		return name === undefined || name === "" ? undefined : name;
	}

	private buildStopTaskTool(): ToolDefinition {
		const router = this;
		return defineTool({
			name: "stop_task",
			label: "Stop a running task",
			description:
				"Abort a running Worker and mark its task cancelled. Use when the user cancels, or when a task is clearly going the wrong way.",
			parameters: Type.Object({
				task_id: Type.String({ description: "Task id to stop." }),
				reason: Type.Optional(Type.String({ description: "Why it was stopped (recorded on the task)." })),
			}),
			async execute(callId, params): Promise<AgentToolResult<any>> {
				try {
					const task = await router.stopTask(params.task_id, params.reason);
					router.turn.dispatches.push(task.id);
					// The card reads `details.threadId`: the task's own thread, which is
					// where its work is written and what a click opens.
					router.recordTurnToolResult(
						callId,
						{
							details: {
								taskId: task.id,
								workerId: task.workerId,
								status: task.status,
								// The thread the work is written in — not the one that asked for it.
								threadId: task.workThreadId ?? task.threadId,
							},
						},
						false,
						"stop_task",
					);
					return {
						content: [{ type: "text", text: `stopped task ${task.id}` }],
						details: { taskId: task.id, status: task.status },
					};
				} catch (err) {
					return {
						content: [{ type: "text", text: `stop failed: ${(err as Error).message}` }],
						details: { error: (err as Error).message },
						isError: true,
					};
				}
			},
		});
	}

	/** A name is what a person sees before opening it. With no title, it answers with the current one. */
	private buildChatTitleTool(): ToolDefinition {
		const router = this;
		return defineTool({
			name: "chat_title",
			label: "Name this chat",
			description: [
				"Read or set the name of the chat you are talking in.",
				"With no `title`: answers what this chat is called now.",
				"With a `title`: renames it — four or five words in the person's own language, naming what this conversation is about (\"Linear projects in flight\", \"Fixing the login redirect\"). Name it once you know what they are after, especially while it is still called \"Chat\"; rename it later only when the subject genuinely changes. Not every turn, and never as a summary of a single request.",
				"A title is not a reply: renaming says nothing to the person, so say your line as usual.",
			].join("\n"),
			parameters: Type.Object({
				title: Type.Optional(
					Type.String({ description: "The chat's new name, or omitted to read the current one." }),
				),
			}),
			async execute(_id, params): Promise<AgentToolResult<any>> {
				const threadId = router.turn.originThreadId;
				const log = router.deps.threadLog;
				if (threadId === undefined || log === undefined) {
					return {
						content: [{ type: "text", text: "this turn answers no chat, so it has no name to change" }],
						details: { renamed: false },
					};
				}
				const title = params.title?.trim();
				if (title === undefined || title === "") {
					const current = log.name(threadId) ?? "(unnamed)";
					return {
						content: [{ type: "text", text: `this chat is called "${current}"` }],
						details: { title: current },
					};
				}
				const entry = log.rename(threadId, title);
				router.deps.publishEntry?.(threadId, entry);
				metrics.counter("mir_router_chat_renamed_total");
				return {
					content: [{ type: "text", text: `renamed this chat to "${title}"` }],
					details: { title, renamed: true },
				};
			},
		});
	}

	private buildListWorkersTool(): ToolDefinition {
		const router = this;
		return defineTool({
			name: "list_workers",
			label: "List Workers",
			description: "List the currently tracked Workers, their tasks and status.",
			parameters: Type.Object({}),
			async execute() {
				const info = router.listWorkers();
				return {
					content: [{ type: "text", text: JSON.stringify(info, null, 2) }],
					details: { count: info.length },
				};
			},
		});
	}

	private buildListTasksTool(): ToolDefinition {
		const router = this;
		return defineTool({
			name: "list_tasks",
			label: "List tasks",
			description:
				"List tasks the agent has dispatched, newest last. Use `recall` with a task id to read its full description or result.",
			parameters: Type.Object({
				status: Type.Optional(
					Type.String({ description: "Filter: queued|running|blocked|done|failed|cancelled" }),
				),
				limit: Type.Optional(Type.Number({ description: "Max tasks to list (default 20)." })),
			}),
			async execute(_id, params): Promise<AgentToolResult<any>> {
				const limit = Math.max(1, Math.min(100, Math.floor(params.limit ?? 20)));
				let all = router.listTasks();
				if (params.status) all = all.filter((t) => t.status === params.status);
				const slice = all.slice(-limit);
				const lines = slice.map(
					(t) =>
						`${t.id} [${t.status}]${t.fast ? " (fast)" : ""} — ${t.title}${t.workerId ? ` (worker ${t.workerId})` : ""}`,
				);
				return {
					content: [{ type: "text", text: lines.length ? lines.join("\n") : "no tasks" }],
					details: { count: slice.length, total: all.length },
				};
			},
		});
	}

	private buildListHandsTool(): ToolDefinition {
		const router = this;
		return defineTool({
			name: "list_hands",
			label: "List hands (execution environments)",
			description:
				"List the execution environments this agent can dispatch work to, with their capabilities, roots and load. " +
				"Workers run on a hand; pass its id to dispatch_task to pin a task there.",
			parameters: Type.Object({}),
			async execute(): Promise<AgentToolResult<any>> {
				const hands = router.deps.hands?.listHands() ?? [];
				const text = hands.length
					? hands
							.map(
								(h) =>
									`${h.endpointId} (${h.kind}${h.connected ? "" : ", offline"}) — exec=${h.capabilities.exec} shell=${h.capabilities.shell} fs=${h.capabilities.fs} git=${h.capabilities.git} running=${h.running}${h.policy.maxConcurrent !== undefined && h.policy.maxConcurrent > 0 ? `/${String(h.policy.maxConcurrent)}` : ""}\n  roots: ${h.policy.roots.join(", ") || "(none)"}`,
							)
							.join("\n")
					: "no hands are connected";
				return { content: [{ type: "text", text }], details: { count: hands.length, hands } };
			},
		});
	}

	// ----- Inbound queue (serialized, batched) -----

	submitTrigger(trigger: Trigger): void {
// Recorded at admission, once, so a retried trigger does not say it twice.
		const said = trigger.text.trim();
		if (said !== "" && PERSON_CHANNELS.has(trigger.channelId) && trigger.threadId !== undefined) {
			this.record(trigger.threadId, { kind: "text", role: "user", text: said });
		}
		// A run is working on this conversation: the person's words join it, rather than wait for
		// the next one. A trigger for another Thread, or an idle Router, queues as it always did.
		const runKey = this.turn.originThreadId ?? SESSION_COLD;
		if (this.turnInFlightSince !== 0 && runKey === (trigger.threadId ?? SESSION_COLD)) {
			void this.steerIntoRun(trigger);
			return;
		}
		this.push({ kind: "trigger", trigger, attempts: trigger.attempts ?? 0 });
	}

	/** Hand an input to the run in flight. If there is none after all, queue it. */
	private async steerIntoRun(trigger: Trigger): Promise<void> {
		const steered = await this.runs?.steer(trigger.threadId ?? SESSION_COLD, trigger.text).catch(() => false);
		if (steered === true) {
			metrics.counter("mir_router_steers_total", 1);
			return;
		}
		this.push({ kind: "trigger", trigger, attempts: trigger.attempts ?? 0 });
	}

	private push(item: InboxItem): void {
		if (this.disposed) return;
		this.inbox.push(item);
		metrics.gauge("mir_router_queue_depth", this.inbox.length);
		this.scheduleDrain();
	}

	/** The timer is never reset, so a steady stream cannot postpone the turn. */
	private scheduleDrain(): void {
		if (this.disposed || this.draining || this.drainTimer) return;
		const delay = this.inbox.length === 1 ? Math.max(0, this.config.batchWindowMs) : 0;
		if (delay === 0) {
			void this.drain();
			return;
		}
		this.drainTimer = setTimeout(() => {
			this.drainTimer = null;
			void this.drain();
		}, delay);
		this.drainTimer.unref();
	}

	private async drain(): Promise<void> {
		if (this.draining || this.disposed) return;
		this.draining = true;
		try {
			while (!this.disposed && this.inbox.length > 0) {
				const batch = this.inbox.splice(0, Math.max(1, this.config.maxBatchSize));
				await this.runTurn(batch);
			}
		} finally {
			this.draining = false;
			metrics.gauge("mir_router_queue_depth", this.inbox.length);
			if (!this.disposed && this.inbox.length > 0) this.scheduleDrain();
		}
	}

	/** The run layer, opened by the first thing that needs it. */
	private async runsNow(): Promise<RunSeam> {
		this.runs ??= await this.runsFactory();
		return this.runs;
	}

	private async runTurn(batch: InboxItem[]): Promise<void> {
		if (batch.length === 0) return;
		const origin = this.originOf(batch);
		// The turn knows the channel and event it is answering, so a dispatch it
		// makes can inherit them: a task with no channel answers nobody.
		this.turn = emptyTurn(origin?.threadId, origin?.channelId, origin?.id, origin?.hand);
		// The thread's state is the turn's own: a client that shows "thinking" is reading
		// this, and a turn that only ends would leave it thinking forever.
		this.markThreadRunning(this.turn.originThreadId);
		// The turn's conversation is the one the batch came from: its own transcript, so
		// nothing it was told in another chat can reach this answer.
		const runKey = this.turn.originThreadId ?? SESSION_COLD;
		this.turnInFlightSince = Date.now();
		metrics.gauge("mir_router_turn_in_flight", 1);
		await this.loadJournal();
		const prompt = this.buildPrompt(batch);
		const triggerCount = batch.filter((i) => i.kind === "trigger").length;
		log.info("router turn start", {
			items: batch.length,
			triggers: triggerCount,
			queue: this.inbox.length,
		});
		try {
			// The run settles before we judge whether the model replied, so attribution
			// cannot race it. Its answer is one entry: a run that narrated a tool call and
			// then answered says the answer, not both.
			this.runs ??= await this.runsFactory();
			const result = await this.runs.run(runKey, prompt);
			this.turn.answer = result.answer;
			this.turn.failure = result.failure;
			await this.ensureReply(batch);
			const duration = Date.now() - this.turn.startedAt;
			metrics.observe("mir_router_turn_ms", duration);
			metrics.observe("mir_router_batch_size", batch.length);
			metrics.counter("mir_router_turns_total");
			metrics.counter("mir_router_dispatches_total", this.turn.dispatches.length);
			log.info("router turn end", {
				ms: duration,
				replies: this.turn.replies.length,
				dispatches: this.turn.dispatches.length,
			});
			this.turnCount++;
			this.lastTurnAt = Date.now();
		} catch (err) {
			await this.handleTurnFailure(batch, err as Error);
		} finally {
			this.turnInFlightSince = 0;
			metrics.gauge("mir_router_turn_in_flight", 0);
			// A stopped turn says nothing, and a name is not what the person stopped:
			// leave it as it is. Any other turn ends with the chat named.
			if (this.turn.stoppedThreads.size === 0) this.nameChatIfPlaceholder(batch);
			this.settleThreadStatus(this.turn.originThreadId);
			this.onTurnDone();
		}
	}

	/** Advice is not a mechanism: this runs at the end of every turn. A work thread is left alone. */
	private nameChatIfPlaceholder(batch: InboxItem[]): void {
		const threadId = this.turn.originThreadId;
		const threadLog = this.deps.threadLog;
		if (threadId === undefined || threadLog === undefined) return;
		const chatId = threadLog.chatOf(threadId);
		if (chatId === undefined) return;
		if (!isPlaceholderChatName(threadLog.name(threadId), chatId)) return;

		let source: string | undefined;
		for (const taskId of this.turn.dispatches) {
			const title = this.tasks.get(taskId)?.title;
			if (title !== undefined && title.trim() !== "") {
				source = title;
				break;
			}
		}
		if (source === undefined) {
// Failing that, the person's opening words — but only when they name something.
			for (const item of batch) {
				if (item.kind !== "trigger") continue;
				const words = item.trigger.text.trim().split(/\s+/).filter((word) => word !== "");
				if (words.length < 4) continue;
				source = item.trigger.text;
				break;
			}
		}
		const title = source === undefined ? undefined : derivedChatTitle(source);
		if (title === undefined) return;

		try {
			const entry = threadLog.rename(threadId, title);
			this.deps.publishEntry?.(threadId, entry);
			metrics.counter("mir_router_chat_named_from_turn_total");
			log.info("named the chat from the turn", { thread: threadId, title });
		} catch (err) {
			log.warn("could not name the chat", { thread: threadId, error: (err as Error).message });
		}
	}

	private async handleTurnFailure(batch: InboxItem[], err: Error): Promise<void> {
		metrics.counter("mir_router_turn_errors_total");
		log.error("router turn failed", { error: err.message, items: batch.length });

		// An aborted turn is a stopped turn, not a failed one: a retry would run
		// the work the person just cancelled, one backoff later.
		if (this.turn.stoppedThreads.size > 0) {
			log.info("router turn stopped; not retrying", { items: batch.length, threads: [...this.turn.stoppedThreads] });
			for (const item of batch) {
				if (item.kind === "trigger") {
					this.deps.store.markEvent(item.trigger.id, "failed", "the person stopped this");
				}
			}
			return;
		}

		const retryable: InboxItem[] = [];
		const exhausted: InboxItem[] = [];
		// Conclusions and recovery notices are retried too: losing the relay of a
		// finished task's result is just as bad as losing the task itself.
		for (const item of batch) {
			const attempts = (item.attempts ?? 0) + 1;
			const retry = attempts < this.config.maxTriggerAttempts;
			if (item.kind === "trigger") {
				if (retry) {
					this.deps.store.bumpEventAttempts(item.trigger.id);
					this.deps.store.markEvent(item.trigger.id, "pending", err.message);
				} else {
					this.deps.store.markEvent(item.trigger.id, "failed", err.message);
				}
			}
			if (retry) retryable.push({ ...item, attempts } as InboxItem);
			else exhausted.push(item);
		}

		if (retryable.length > 0) {
			// Re-queue at the front so ordering is preserved, then back off.
			this.inbox.unshift(...retryable);
			metrics.counter("mir_router_turn_retries_total");
			await sleep(this.config.routerRetryBackoffMs);
		}

		// Tell the human when we give up, instead of silently swallowing the event.
		const origin = this.originOf(exhausted);
		if (origin) {
			const text = redactSecrets(
				`I couldn't complete that request (${err.message}). The event is recorded; nothing was lost.`,
			);
			await this.say(origin.threadId, origin.channelId, text, { eventId: origin.id });
		}
	}

	/** The product's channel writes into the thread itself, so logging it here would post it twice. */
	private async say(
		threadId: string | undefined,
		channelId: string | undefined,
		text: string,
		ctx: { eventId?: string } = {},
	): Promise<void> {
		const channel = this.deps.channels.find((candidate) => candidate.id === channelId);
		if (channel === undefined) {
			this.record(threadId, { kind: "text", role: "assistant", text });
			return;
		}
		if (channel.id === "anomalous") {
// `say` always knows the thread; resolving again is how a reply lands elsewhere.
			const deliverTo = (channel as { deliverTo?: (id: string, said: string) => Promise<void> }).deliverTo;
			if (threadId !== undefined && deliverTo !== undefined) {
				await deliverTo.call(channel, threadId, text).catch((err: unknown) =>
					log.warn("could not deliver a reply", { channel: channelId, error: (err as Error).message }),
				);
				return;
			}
		}
		if (channel.id !== "anomalous") this.record(threadId, { kind: "text", role: "assistant", text });
		await channel
			.respond(text, {
				...(ctx.eventId === undefined ? {} : { eventId: ctx.eventId }),
				...(threadId === undefined ? {} : { threadId }),
			})
			.catch((err: unknown) =>
				log.warn("could not deliver a reply", { channel: channelId, error: (err as Error).message }),
			);
	}

	/** Deliver the model's plain text when it acted through no tool at all. */
	private async ensureReply(batch: InboxItem[]): Promise<void> {
		if (this.turn.stoppedThreads.size > 0) return;
		if (this.turn.replies.length > 0 || this.turn.dispatches.length > 0) return;
		const text = this.turn.answer.trim();
		if (!text) return;
		const origin = this.originOf(batch);
		if (!origin) return;
		const channel = this.channelFor(origin.channelId);
		if (!channel) return;
		log.warn("router answered without a response tool; using fallback delivery", {
			channel: origin.channelId,
			event: origin.id,
		});
		metrics.counter("mir_router_fallback_replies_total", 1, { channel: origin.channelId });
		await this.say(origin.threadId, origin.channelId, redactSecrets(text), { eventId: origin.id });
	}

	private originOf(
		batch: InboxItem[],
	): { channelId: string; id?: string; threadId?: string; hand?: string } | undefined {
		for (let i = batch.length - 1; i >= 0; i--) {
			const item = batch[i]!;
			if (item.kind === "trigger") {
				return {
					channelId: item.trigger.channelId,
					id: item.trigger.id,
					threadId: item.trigger.threadId,
					...(item.trigger.hand === undefined ? {} : { hand: item.trigger.hand }),
				};
			}
			if (item.kind === "conclusion" && item.channelId) {
				return { channelId: item.channelId, id: item.replyTo, threadId: item.threadId };
			}
			if (item.kind === "recovery" && item.channelId) {
				return { channelId: item.channelId, id: item.replyTo, threadId: item.threadId };
			}
			if (item.kind === "worker-exit") {
				const task = this.tasks.get(item.taskId);
				if (task?.channelId) {
					return { channelId: task.channelId, id: task.replyTo, threadId: task.threadId };
				}
			}
		}
		return undefined;
	}

	private channelFor(channelId: string): Channel | undefined {
		return this.deps.channels.find((c) => c.id === channelId) ?? this.deps.channels[0];
	}

	private buildPrompt(batch: InboxItem[]): string {
		const lines: string[] = ["=== Inbound (Router turn) ===", ""];

// The Router has no filesystem, so without this it invents a path from the brain's cwd.
		const hand = this.turn.originHand === undefined ? undefined : this.handFor(this.turn.originHand);
		if (hand !== undefined) {
			const where = hand.policy.roots.length > 0 ? ` Its files are at ${hand.policy.roots.join(", ")}.` : "";
			lines.push(
				`This conversation's work runs in “${hand.name}”.${where}`,
				"That is where their files are. Call it by that name if you must; never call it a channel or a machine, and never quote an identifier.",
				"",
			);
		}

		for (const item of batch) {
			switch (item.kind) {
				case "trigger": {
					const t = item.trigger;
					const thread = t.threadId ? this.deps.threads.getThread(t.threadId) : undefined;
					const related = [
						...(thread ? [this.threadObjectId(thread.id), ...thread.subscriberWorkerIds.map((w) => `worker:${w}`)] : []),
					];
					// Inline a summary, spill the full text: the model can `recall` it.
					const objectId = `trigger:${t.id}`;
					this.deps.context.spill({
						id: objectId,
						type: "trigger",
						summary: `${t.channelId}${t.threadId ? ` thread=${t.threadId}` : " (new thread)"} from=${
							t.metadata?.["user"] ?? t.metadata?.["from"] ?? "unknown"
						} :: ${t.text.replace(/\s+/g, " ")}`,
						ref: `mir://event/${t.id}`,
						inlineIds: related,
					});
					lines.push(
						this.deps.context.inline({
							id: objectId,
							type: "trigger",
// No ids: a model shown one repeats it to the person.
							summary: `${t.channelId} from=${t.metadata?.["user"] ?? "unknown"} :: ${t.text}`,
							relatedIds: related,
						}),
					);
					lines.push("");
					break;
				}
				case "conclusion": {
					const objectId = `conclusion:${item.taskId}:${Date.now()}`;
					this.deps.context.spill({
						id: objectId,
						type: "conclusion",
						summary: `worker ${item.workerId} / task ${item.taskId}${item.failed ? " (FAILED)" : ""}: ${item.text.replace(/\s+/g, " ")}`,
						ref: `mir://task/${item.taskId}`,
						inlineIds: [`task:${item.taskId}`, `worker:${item.workerId}`],
					});
					lines.push(
						this.deps.context.inline({
							id: objectId,
							type: "conclusion",
							summary: `worker ${item.workerId} finished task ${item.taskId}${item.failed ? " (FAILED)" : ""}:\n${item.text}`,
							relatedIds: [`task:${item.taskId}`, `worker:${item.workerId}`],
						}),
					);
					if (item.channelId) {
						lines.push(
							`  origin: channel=${item.channelId}${item.replyTo ? ` reply_to=${item.replyTo}` : ""}${
								item.threadId ? ` thread=${item.threadId}` : ""
							}`,
						);
					}
					lines.push("");
					break;
				}
				case "worker-exit":
					lines.push(
						`[worker-exit] ${item.workerId} (task ${item.taskId}) exited without a conclusion: ${item.reason}`,
						"",
					);
					break;
				case "recovery":
					lines.push(`[recovery] ${item.text}`, "");
					break;
				case "signal":
					lines.push(`[signal] ${item.text}`, "");
					break;
			}
		}

		lines.push(this.journalBlock());
		lines.push(this.conversationBlock(batch));
		lines.push(this.scratchpadBlock());
		lines.push(this.stateBlock());
		lines.push(this.instructionsBlock());
		return lines.join("\n");
	}

	/** The session is not this chat's, so the log is what makes a turn answer this conversation. */
	private conversationBlock(batch: InboxItem[]): string {
		const threadId = this.originOf(batch)?.threadId;
		const threadLog = this.deps.threadLog;
		if (threadLog === undefined || threadId === undefined || threadId === "") return "";
		const entries = threadLog.entries(threadId, 0, CONVERSATION_SCAN);
// The history ends where the batch begins, so the person's message is not said twice.
		const incoming = new Set(
			batch.flatMap((item) => (item.kind === "trigger" ? [item.trigger.text.trim()] : [])),
		);
		let cut = entries.length;
		for (let index = entries.length - 1; index >= 0; index -= 1) {
			const entry = entries[index]!;
			if (entry.kind === "text" && entry.role === "user" && incoming.has(entry.text.trim())) cut = index;
		}
		const lines: string[] = [];
		for (const entry of entries.slice(0, cut)) {
			const line = conversationLine(entry);
			if (line !== undefined) lines.push(line);
		}
		if (lines.length === 0) return "";
// A budget, not a count: the tail is the working set, the journal is the memory.
		const kept: string[] = [];
		let chars = 0;
		for (let index = lines.length - 1; index >= 0; index -= 1) {
			const line = lines[index]!;
			const atFloor = kept.length < CONVERSATION_MIN_LINES;
			if (!atFloor && (chars + line.length > CONVERSATION_TAIL_CHARS || kept.length >= CONVERSATION_TAIL_LINES)) break;
			kept.unshift(line);
			chars += line.length + 1;
		}
		const dropped = lines.length - kept.length;
		return [
			"=== This conversation, oldest first ===",
			"Everything below already happened in this chat. It is the record, not a summary: answer from it before dispatching anything.",
			// The moment the window starts forgetting, say so — and say what to do
			// about it. This is what keeps the journal current without a timer.
			...(dropped > 0
				? [
						`(… ${dropped} earlier line(s) not shown. If any of them still matter, they belong in your journal — and \`read_log\` will fetch them.)`,
					]
				: []),
			...kept,
			"",
		].join("\n");
	}

	private stateBlock(): string {
		const live = this.listWorkers().filter((w) => w.status === "busy" || w.status === "blocked");
		const recentTasks = this.listTasks().slice(-5);
		const parts: string[] = ["=== State ==="];
		const hands = this.deps.hands?.listHands() ?? [];
		if (hands.length) {
			parts.push(
				// By name: the id is machinery, and a model shown an id repeats it to the
				// person. The roots go with it, because that is the only path it knows.
				`hands: ${hands.filter((h) => h.connected).length} connected — ` +
					hands
						.map((h) => {
							const roots = h.policy.roots.length > 0 ? ` at ${h.policy.roots.join(", ")}` : "";
							return `“${h.name}”${h.connected ? "" : " (offline)"}${roots} can-exec=${h.capabilities.exec}`;
						})
						.join("; "),
			);
		}
		parts.push(
			`workers: ${live.length} active of ${this.anchors.size} tracked (capacity ${this.config.maxConcurrentWorkers}), queued tasks: ${this.dispatchQueue.length}`,
		);
		if (live.length) {
			parts.push(
				"active: " +
					live
						.map((w) => `${w.id}→${w.taskId} (${w.status})`)
						.join(", "),
			);
		}
		if (recentTasks.length) {
			parts.push(
				"recent tasks: " +
					recentTasks.map((t) => `${t.id}[${t.status}] ${t.title}`).join("; "),
			);
		}
		return parts.join("\n") + "\n";
	}

	private instructionsBlock(): string {
		const channelTools = this.deps.channels.map((c) => `respond_${c.id}`).join(", ");
		return [
			"=== How to act ===",
			`Your tools: ${channelTools} (say something to the person), dispatch_task (start work), stop_task, list_workers, list_tasks, list_hands, chat_title (read or set this chat's name), recall (read spilled context by id), use_skill (read one of your skills), journal (rewrite what you remember about this conversation), scratchpad (what is in flight and what you planned), read_log (read further back, or a task's own log).`,
// The skill is the only copy: a rule stated twice drifts. The tool list above is the
// exception: it is the turn's inventory of what exists, and a tool left out of it is a
// tool the model never calls. A test holds it to ROUTER_TOOL_NAMES.
			"You do not do work yourself: a Worker does. Read the `dispatch` skill before you act on a request — it holds the five things you answer yourself, and why everything else is a dispatch. Read `chat-title` before you end a turn.",
			"If you need context that is not in this turn, call recall with an id or a query rather than guessing.",
			"",
			`Channels: ${this.deps.channels.map((c) => c.id).join(", ")}. Always reply through respond_<channel> with reply_to = the event id — never as plain assistant text.`,
		].join("\n");
	}

	private threadObjectId(threadId: string): string {
		return `thread:${threadId}`;
	}

	// ----- Worker lifecycle -----

	async dispatchTask(input: TaskInput): Promise<Task> {
		if (this.disposed) throw new Error("router disposed");
		if (input.threadId !== undefined && this.turn.stoppedThreads.has(input.threadId)) {
			log.info("dispatch refused: the person stopped this turn", { thread: input.threadId, title: input.title });
			throw new Error("The person stopped this. Do not dispatch, and do not answer — say nothing.");
		}
		const now = Date.now();
		const id = input.id ?? `task-${crypto.randomUUID()}`;
		const atCapacity = this.atCapacity();
		const full: Task = {
			id,
			title: input.title,
			description: input.description,
			...(input.instructions === undefined ? {} : { instructions: input.instructions }),
			threadId: input.threadId,
			channelId: input.channelId,
			replyTo: input.replyTo,
			status: atCapacity ? "queued" : "running",
			createdAt: now,
			updatedAt: now,
			fast: input.fast ?? false,
			endpointId: input.endpointId,
			...(input.parentTaskId === undefined ? {} : { parentTaskId: input.parentTaskId }),
			depth: input.parentTaskId === undefined ? 0 : (this.tasks.get(input.parentTaskId)?.depth ?? 0) + 1,
		};
		this.tasks.set(id, full);
		this.deps.store.upsertTask(full);

// Minted by the dispatch, not by the Worker's start: a card made before it points at the chat.
		if (input.parentTaskId === undefined) this.workThreadFor(full);

// A check says nothing to a person: its answer is its parent's tool result.
		if (input.parentTaskId !== undefined) {
			metrics.counter("mir_tasks_nested_total");
			if (atCapacity) {
				this.dispatchQueue.push({ taskId: id, input });
				return full;
			}
			await this.startWorker(full);
			return full;
		}

// The dispatch writes its own line, so the list cannot drift by forgetting.
		this.addScratchpadItem({
			kind: "outstanding",
			text: `${input.title}${input.endpointId === undefined ? "" : ` — on ${input.endpointId}`}`,
			...(input.threadId === undefined ? {} : { threadId: input.threadId }),
			taskId: id,
		});
		this.record(input.threadId, {
			kind: "status",
			status: atCapacity ? "waiting" : "running",
			note: `dispatched: ${input.title}${input.endpointId === undefined ? "" : ` on ${input.endpointId}`}`,
		});
		this.recordCard(input.threadId, id);
		this.deps.context.spill({
			id: `task:${id}`,
			type: "task",
			summary: `${input.title} — ${input.description.replace(/\s+/g, " ")}`,
			ref: `mir://task/${id}`,
			inlineIds: input.threadId ? [this.threadObjectId(input.threadId)] : [],
		});

		if (atCapacity) {
			if (this.dispatchQueue.length >= this.config.maxDispatchQueue) {
				full.status = "failed";
				full.error = "dispatch queue full";
				full.updatedAt = Date.now();
				this.deps.store.upsertTask(full);
				throw new Error(`dispatch queue full (${this.config.maxDispatchQueue} waiting)`);
			}
			this.dispatchQueue.push({ taskId: id, input });
			metrics.counter("mir_tasks_queued_total");
			log.info("task queued (worker capacity full)", { task: id, queue: this.dispatchQueue.length });
			return full;
		}

		await this.startWorker(full);
		return full;
	}

	/** The child runs on the same hand, and its conclusion is this call's result. Depth stops at one. */
	async dispatchChildTask(
		parentTaskId: string,
		input: { title: string; description: string; instructions?: string },
	): Promise<{ ok: boolean; text: string }> {
		const parent = this.tasks.get(parentTaskId);
		if (parent === undefined) return { ok: false, text: `no such task: ${parentTaskId}` };
		if ((parent.depth ?? 0) >= 1) {
			return { ok: false, text: "a check cannot dispatch a check: one level is the depth" };
		}
		let runningChecks = 0;
		for (const task of this.tasks.values()) {
			if (task.parentTaskId !== undefined && (task.status === "running" || task.status === "queued")) runningChecks += 1;
		}
		if (runningChecks >= this.config.maxNestedWorkers) {
			return { ok: false, text: `too many checks running (${this.config.maxNestedWorkers}); wait for one to finish` };
		}
		const id = `task-${crypto.randomUUID()}`;
		const task = await this.dispatchTask({
			id,
			title: input.title,
			description: input.description,
			...(input.instructions === undefined ? {} : { instructions: input.instructions }),
			// Same hand as the parent: a check inside a space must read that space.
			...(parent.endpointId === undefined ? {} : { endpointId: parent.endpointId }),
			parentTaskId,
		});
		const anchorId = this.anchors.get(task.id);
		if (anchorId === undefined) {
			return { ok: false, text: "the check could not start" };
		}
		// The check's conclusion is this call's result, so it waits where it stands.
		const runs = await this.runsNow();
		const outcome = await runs.waitWorker(anchorId);
		const result = outcome.status === "completed" ? outcome.result : undefined;
		if (result === undefined) return { ok: false, text: "the check was stopped" };
		const text = await runs.answerOf(result.conversationId);
		return { ok: result.status === "done", text };
	}

	/** Only the daemon knows the whole tree, so a message naming an unrelated task is refused. */
	async routeMessage(fromTaskId: string, to: string, text: string): Promise<{ ok: boolean; error?: string }> {
		const from = this.tasks.get(fromTaskId);
		if (from === undefined) return { ok: false, error: "this worker has no task" };
		let target: Task | undefined;
		if (to === "parent") {
			target = from.parentTaskId === undefined ? undefined : this.tasks.get(from.parentTaskId);
			if (target === undefined) return { ok: false, error: "this task has no parent" };
		} else {
			target = this.tasks.get(to);
			// Only a child of this Worker, or its own parent: an agent may talk along the
			// edge it was given, not to arbitrary tasks in the brain.
			const related = target !== undefined && (target.parentTaskId === from.id || from.parentTaskId === target.id);
			if (target === undefined || !related) return { ok: false, error: `no related task ${to}` };
		}
		const targetAnchor = this.anchors.get(target.id);
		if (targetAnchor === undefined) return { ok: false, error: `${to} has no worker yet` };
		const delivered = await (await this.runsNow()).steerWorker(targetAnchor, `${from.title}: ${text}`);
		if (!delivered) return { ok: false, error: `${to} is not connected` };
		metrics.counter("mir_agent_messages_total");
		return { ok: true };
	}

	/** Stop a check this Worker dispatched, and nothing else. */
	async stopChild(fromTaskId: string, taskId: string): Promise<{ ok: boolean; error?: string }> {
		const from = this.tasks.get(fromTaskId);
		const target = this.tasks.get(taskId);
		if (from === undefined || target === undefined) return { ok: false, error: "no such task" };
		if (target.parentTaskId !== from.id) return { ok: false, error: "that task is not yours to stop" };
		try {
			await this.stopTask(taskId, "stopped by the Worker that asked for it");
			return { ok: true };
		} catch (err) {
			return { ok: false, error: (err as Error).message };
		}
	}

	/** Start a Worker: a background anchor owns its conversation, and its answer arrives later (ADR 0008). */
	private async startWorker(task: Task): Promise<void> {
		const workThread = this.workThreadFor(task);
		const threadIds = workThread === undefined ? [] : [workThread];
		this.workerThreads.set(task.id, threadIds);
		task.status = "running";
		task.updatedAt = Date.now();
		this.deps.store.upsertTask(task);
		if (task.threadId) this.deps.threads.subscribe(task.id, task.threadId);

		const hand = task.endpointId === undefined ? undefined : this.handFor(task.endpointId);
		const root = hand?.policy.roots[0];
		// One renderer for every task: the person's line, the brief, what it may touch.
		const brief = taskMessage({
			taskId: task.id,
			title: task.title,
			description: task.description,
			...(task.instructions === undefined ? {} : { instructions: task.instructions }),
			capabilities: this.config.workerCapabilities,
			...(task.endpointId === undefined ? {} : { endpointId: task.endpointId }),
			...(root === undefined ? {} : { handRoot: root }),
			...(hand?.name === undefined || hand.name === "" ? {} : { handName: hand.name }),
			hasHands: this.deps.hands !== undefined,
		});

		let anchorId: TaskId<WorkerTaskResult>;
		const runs = await this.runsNow();
		try {
			anchorId = await runs.dispatchWorker(task.threadId ?? SESSION_COLD, {
				taskId: task.id,
				brief,
				agent: {
					model: this.modelRefFor(task),
					tools: this.workerToolNames(task, hand),
					instructions: await this.workerInstructions(),
					...(root === undefined ? {} : { cwd: root }),
				},
				...(hand === undefined || root === undefined
					? {}
					: { hand: { endpointId: hand.endpointId, root } }),
				// The Router's own dispatch is depth 0; a check is 1, and a check may not dispatch.
				depth: task.parentTaskId === undefined ? 0 : 1,
				requestId: `worker:${task.id}`,
			});
		} catch (err) {
			this.settleWorkerFailure(task.id, `could not start the worker: ${(err as Error).message}`);
			return;
		}
		task.workerId = String(anchorId);
		this.anchors.set(task.id, anchorId);
		this.deps.store.upsertTask(task);
		metrics.counter("mir_worker_spawns_total", 1, { fast: String(Boolean(task.fast)) });
		log.info("worker started", {
			task: task.id,
			anchor: String(anchorId),
			model: task.fast ? this.config.fastModelId : this.config.modelId,
			hand: task.endpointId ?? "none",
		});
		void runs
			.waitWorker(anchorId)
			.then((outcome) => this.settleWorker(task.id, outcome))
			.catch((err) => this.settleWorkerFailure(task.id, (err as Error).message));
	}

	/** A Worker ended. Its words are the assistant entry it finished with, not a stream of deltas. */
	private async settleWorker(taskId: string, outcome: TaskOutcome<WorkerTaskResult>): Promise<void> {
		const task = this.tasks.get(taskId);
		if (task === undefined) return;
		this.anchors.delete(taskId);
		// A stop already decided this task's status, and the anchor ending is its consequence.
		if (task.status === "cancelled") {
			this.workerThreads.delete(taskId);
			if (task.threadId) this.deps.threads.removeWorker(taskId);
			this.drainDispatchQueue();
			return;
		}
		const result = outcome.status === "completed" ? outcome.result : undefined;
		if (result === undefined) {
			this.settleWorkerFailure(taskId, outcome.status === "aborted" ? "the worker was stopped" : "the worker ended without a result");
			return;
		}
		const said = await this.runs?.answerOf(result.conversationId).catch(() => "") ?? "";
		const failed = result.status !== "done";
		const words = said.trim() === "" ? (result.reason ?? "the worker ended without saying anything") : said;
		const threadIds = this.workerThreads.get(taskId) ?? [];
		this.workerThreads.delete(taskId);

// A check's conclusion is its parent's tool result, not a message to a person.
		if (task.parentTaskId !== undefined) {
			task.status = failed ? "failed" : "done";
			task.result = failed ? undefined : words;
			if (failed) task.error = words;
			task.updatedAt = Date.now();
			this.deps.store.upsertTask(task);
			metrics.counter("mir_tasks_completed_total", 1, { status: task.status, nested: "true" });
			if (task.threadId) this.deps.threads.removeWorker(taskId);
			this.drainDispatchQueue();
			return;
		}
		if (task.threadId) this.deps.threads.removeWorker(taskId);

// In a chat it is the answer and is delivered there; elsewhere it is a "done" marker.
		const reportThread = task.threadId;
		const reportIsChat =
			reportThread !== undefined && reportThread !== "" && this.deps.threadLog?.chatOf(reportThread) !== undefined;

// The work thread's own record: what it said, then that it ended.
		for (const threadId of threadIds) {
			if (reportIsChat && threadId === reportThread) continue;
			this.record(threadId, { kind: "text", role: "assistant", text: words, workerId: task.workerId });
			this.record(threadId, {
				kind: "status",
				status: failed ? "failed" : "done",
				note: `worker ${task.workerId ?? taskId} ${failed ? "failed" : "finished"}`,
			});
		}

		task.status = failed ? "failed" : "done";
		task.result = failed ? undefined : words;
		if (failed) task.error = words;
		else delete task.error;
		task.updatedAt = Date.now();
		this.deps.store.upsertTask(task);
		metrics.counter("mir_tasks_completed_total", 1, { status: task.status, fast: String(Boolean(task.fast)) });
		this.closeScratchpadForTask(task.id, failed ? "dropped" : "done");
		// The card, now that the task has its answer: a reload renders this one
		// and asks the app server for the state, so it is never stale.
		this.recordCard(task.threadId, task.id);
		metrics.observe("mir_task_duration_ms", Date.now() - task.createdAt, { fast: String(Boolean(task.fast)) });
		this.deps.context.spill({
			id: `task:${task.id}`,
			type: "task",
			summary: `${task.title} [${failed ? "failed" : "done"}] — ${words.replace(/\s+/g, " ")}`,
			ref: `mir://task/${task.id}`,
			inlineIds: [`worker:${task.workerId ?? taskId}`],
		});
		this.drainDispatchQueue();

// Now, not on a later turn: a model asked to relay an answer says it twice.
		if (reportIsChat && reportThread !== undefined) {
// Once: the product's channel writes into the thread, every other channel is logged here.
			await this.say(reportThread, task.channelId, redactSecrets(words), {
				...(task.replyTo === undefined ? {} : { eventId: task.replyTo }),
			});
// The turn the dispatch opened is over, or the chat keeps its loader up.
			this.record(reportThread, { kind: "status", status: "idle", note: "the worker finished" });
			metrics.counter("mir_conclusions_delivered_direct_total");
			return;
		}

		this.push({
			kind: "conclusion",
			workerId: task.workerId ?? taskId,
			taskId,
			text: words,
			channelId: task.channelId,
			replyTo: task.replyTo,
			threadId: reportThread,
			...(failed ? { failed: true } : {}),
		});
	}

	/** A Worker that never got to speak: no anchor, or an anchor that could not run. */
	private settleWorkerFailure(taskId: string, reason: string): void {
		const task = this.tasks.get(taskId);
		if (task === undefined) return;
		this.anchors.delete(taskId);
		if (task.status === "cancelled") {
			this.workerThreads.delete(taskId);
			if (task.threadId) this.deps.threads.removeWorker(taskId);
			this.drainDispatchQueue();
			return;
		}
		const threadIds = this.workerThreads.get(taskId) ?? [];
		this.workerThreads.delete(taskId);
		task.status = "failed";
		task.error = reason;
		task.updatedAt = Date.now();
		this.deps.store.upsertTask(task);
		if (task.threadId) this.deps.threads.removeWorker(taskId);
		metrics.counter("mir_tasks_completed_total", 1, { status: "failed", fast: String(Boolean(task.fast)) });
		this.closeScratchpadForTask(task.id, "dropped");
		this.recordCard(task.threadId, task.id);
		for (const threadId of threadIds) {
			this.record(threadId, { kind: "status", status: "failed", note: reason });
		}
		this.drainDispatchQueue();
		this.push({ kind: "worker-exit", workerId: task.workerId ?? taskId, taskId, reason });
	}

	/**
	 * The fast path: an event on a subscribed thread goes straight to the Worker that owns it,
	 * without a Router turn. The event id travels with it, so the Worker can hand it back.
	 */
	async deliverEventToWorker(taskId: string, event: ChannelEvent): Promise<boolean> {
		const anchorId = this.anchors.get(taskId);
		if (anchorId === undefined) return false;
		const runs = await this.runsNow();
		if (!(await runs.steerWorker(anchorId, event.text))) return false;
		await runs.markEventFor(anchorId, event.id, event.threadId ?? "").catch(() => {});
		return true;
	}

	/** A Worker handed an event back: it is not theirs. Re-route it. */
	private releaseForTask(taskId: string, eventId: string, reason: string): boolean {
		const stored = this.deps.store.getEvent(eventId);
		if (stored === undefined) return false;
		if (taskId !== "") {
			this.deps.threads.removeWorker(taskId);
			const threads = this.workerThreads.get(taskId);
			if (threads !== undefined) this.workerThreads.set(taskId, threads.filter((t) => t !== stored.threadId));
		}
		log.info("worker released event", { task: taskId, event: eventId, reason });
		metrics.counter("mir_worker_releases_total");
		this.push({
			kind: "trigger",
			trigger: {
				id: stored.id,
				channelId: stored.channelId,
				kind: this.deps.channels.find((c) => c.id === stored.channelId)?.kind ?? "http",
				text: stored.text,
				payload: stored.payload,
				receivedAt: stored.receivedAt,
				threadId: stored.threadId,
				replyTo: stored.replyTo,
				metadata: { ...(stored.from ? { from: stored.from } : {}), released_by: taskId, release_reason: reason },
			},
			attempts: stored.attempts,
		});
		return true;
	}

	/** A Worker asked to stop receiving a Thread. */
	private unsubscribeForTask(taskId: string, threadId: string, reason?: string): void {
		if (taskId !== "") this.deps.threads.removeWorker(taskId);
		this.deps.threads.unsubscribe(taskId, threadId);
		const threads = this.workerThreads.get(taskId);
		if (threads !== undefined) this.workerThreads.set(taskId, threads.filter((t) => t !== threadId));
		log.info("worker unsubscribed from thread", { task: taskId, thread: threadId, reason });
	}

	/** What a Worker's control tools may ask of the Router. There is no protocol: one process. */
	readonly workerControls: WorkerControls = {
		release: (taskId, eventId, reason) => this.releaseForTask(taskId, eventId, reason),
		unsubscribe: (taskId, threadId, reason) => this.unsubscribeForTask(taskId, threadId, reason),
		message: (fromTaskId, to, text) => this.routeMessage(fromTaskId, to, text),
		stopChild: (taskId, target) => this.stopChild(taskId, target),
		dispatchChild: (parentTaskId, input) => this.dispatchChildTask(parentTaskId, input),
	};

	/** The tools a Worker is offered: the hand's, the task's, and the library's when a shell is granted. */
	private workerToolNames(task: Task, hand: { capabilities: { shell: boolean } } | undefined): string[] {
		const names: string[] = ["use_skill", "exec", "read", "write", "edit", "message", "release_event", "unsubscribe_thread"];
		// A check gets neither: depth stops at one, as a tool list rather than a refusal.
		if (task.parentTaskId === undefined) names.push("stop_task", "dispatch_task");
		// The library's shell tool runs a string; a hand refuses those unless it granted a shell.
		if (hand?.capabilities.shell === true) names.push("bash");
		return names;
	}

	/** The Worker's system prompt, built once: skills are read by `use_skill`, so nothing varies per task. */
	private async workerInstructions(): Promise<string> {
		this.workerPrompt ??= [WORKER_PROMPT, await skillCatalogue("worker"), ...WORKER_INVARIANTS]
			.filter((part) => part !== "")
			.join("\n\n");
		return this.workerPrompt;
	}

	private modelRefFor(task: Task): ModelRef {
		return this.deps.modelRef(task.fast === true);
	}

	/** Is another Worker allowed to start? Concurrency is a real resource even without processes. */
	private atCapacity(): boolean {
		let running = 0;
		for (const task of this.tasks.values()) if (task.status === "running") running += 1;
		return running >= this.config.maxConcurrentWorkers;
	}

	private drainDispatchQueue(): void {
		while (this.dispatchQueue.length > 0 && !this.atCapacity()) {
			const next = this.dispatchQueue.shift()!;
			const task = this.tasks.get(next.taskId);
			// The task may have been cancelled while it waited.
			if (!task || task.status !== "queued") continue;
			void this.startWorker(task).catch((err) => {
				log.error("queued task start failed", { task: task.id, error: (err as Error).message });
			});
		}
	}

	async stopTask(taskId: string, reason?: string): Promise<Task> {
		const task = this.tasks.get(taskId);
		if (!task) throw new Error(`unknown task ${taskId}`);
		task.status = "cancelled";
		task.error = reason ?? "stopped by operator";
		task.updatedAt = Date.now();
		this.deps.store.upsertTask(task);
		// A stop from the card goes through the same path as a stop from anywhere
		// else, and the card learns it from the log like every other client.
		this.recordCard(task.threadId, task.id);
		this.closeScratchpadForTask(task.id, "dropped");
		// A queued task has no worker yet: just remove it from the queue.
		const queueIdx = this.dispatchQueue.findIndex((i) => i.taskId === taskId);
		if (queueIdx >= 0) this.dispatchQueue.splice(queueIdx, 1);
		const anchorId = this.anchors.get(taskId);
		if (anchorId !== undefined) {
			// Aborting the anchor aborts the Worker's conversation and everything it owns.
			this.anchors.delete(taskId);
			this.workerThreads.delete(taskId);
			await this.runs?.stopWorker(anchorId).catch(() => {});
		}
		if (task.workerId !== undefined) this.deps.threads.removeWorker(taskId);
		metrics.counter("mir_tasks_completed_total", 1, { status: "cancelled", fast: String(Boolean(task.fast)) });
		this.drainDispatchQueue();
		return task;
	}

	/** Every task on the thread, queued or running, and the turn in flight. */
	/** The turn ends, its tasks stop, and a dispatch arriving after this is refused. */
	async stopThread(threadId: string, reason?: string): Promise<Task[]> {
		const why = reason ?? "stopped from the thread";
		this.turn.stoppedThreads.add(threadId);
		const tasks = [...this.tasks.values()].filter(
			(task) => task.threadId === threadId && (task.status === "running" || task.status === "queued"),
		);
		const stopped: Task[] = [];
		for (const task of tasks) {
			try {
				stopped.push(await this.stopTask(task.id, why));
			} catch {
				/* already gone: nothing to stop */
			}
		}
		const answeringThisThread = this.turnInFlightSince !== 0 && this.turn.originThreadId === threadId;
		log.info("thread stopped", { thread: threadId, reason: why, tasks: stopped.length, turnAborted: answeringThisThread });
		if (answeringThisThread) {
			// Only that conversation's run: a stop in one chat is not a stop in
			// every other chat the Harness is holding.
			await this.runs?.abort(threadId).catch(() => {});
		}
		// An entry of its own, which also moves the thread's state: a stop is not an
		// absence of a reply.
		this.record(threadId, { kind: "stop", note: why });
		// And the cards say stopped, so a reload does not show a spinner for work
		// that ended.
		for (const task of stopped) this.recordCard(threadId, task.id);
		return stopped;
	}

	// ----- Restore / recovery -----

	/**
	 * Re-attach to the Workers a restart left running.
	 *
	 * The anchor is durable, so a Worker whose anchor is still live is still working and is simply
	 * waited for again. One with no anchor has nothing to wait on, and says so rather than being
	 * forgotten (ADR 0008).
	 */
	private restore(): void {
		for (const task of this.deps.store.listTasks()) this.tasks.set(task.id, task);
		const orphaned: Task[] = [];
		const reattach: Array<{ task: Task; anchorId: TaskId<WorkerTaskResult> }> = [];
		for (const task of this.listTasks()) {
			if (task.status !== "running" && task.status !== "blocked") continue;
			const anchorId = task.workerId === undefined ? Number.NaN : Number(task.workerId);
			if (Number.isFinite(anchorId)) {
				this.anchors.set(task.id, anchorId as TaskId<WorkerTaskResult>);
				reattach.push({ task, anchorId: anchorId as TaskId<WorkerTaskResult> });
				continue;
			}
			task.status = "failed";
			task.error = "the daemon restarted and this task has no worker";
			task.updatedAt = Date.now();
			this.deps.store.upsertTask(task);
			orphaned.push(task);
		}
		// Queued tasks with no worker: put them back on the dispatch queue.
		for (const task of this.listTasks()) {
			if (task.status === "queued" && !this.dispatchQueue.some((i) => i.taskId === task.id)) {
				this.dispatchQueue.push({
					taskId: task.id,
					input: {
						id: task.id,
						title: task.title,
						description: task.description,
						threadId: task.threadId,
						channelId: task.channelId,
						replyTo: task.replyTo,
						fast: task.fast,
					},
				});
			}
		}
		if (orphaned.length > 0) {
			// One item per task so each affected channel gets its own reply.
			for (const task of orphaned) {
				this.push({
					kind: "recovery",
					text: [
						`The daemon restarted while task ${task.id} "${task.title}" was running.`,
						`It is now marked failed (${task.error ?? "interrupted"}).`,
						"Tell this channel what happened, and offer to re-dispatch if the work still matters.",
					].join("\n"),
					channelId: task.channelId,
					replyTo: task.replyTo,
					threadId: task.threadId,
				});
			}
			metrics.counter("mir_tasks_interrupted_total", orphaned.length);
		}
		if (reattach.length > 0) {
			void this.reattach(reattach).catch((err) => {
				log.error("could not re-attach to the workers a restart left", { error: (err as Error).message });
			});
		}
		if (this.dispatchQueue.length > 0) this.drainDispatchQueue();
	}

	/** Wait again for anchors that outlived the process that started them. */
	private async reattach(pending: Array<{ task: Task; anchorId: TaskId<WorkerTaskResult> }>): Promise<void> {
		const runs = await this.runsNow();
		for (const { task, anchorId } of pending) {
			void runs
				.waitWorker(anchorId)
				.then((outcome) => this.settleWorker(task.id, outcome))
				.catch((err) => this.settleWorkerFailure(task.id, (err as Error).message));
		}
	}

	/** Queue a system signal for the Router (MCP changes, watchdog notes, …). */
	submitSignal(text: string): void {
		this.push({ kind: "signal", text });
	}

	// ----- Introspection -----

	private onTurnDone(): void {
		this.deps.onTurnComplete();
	}

	listTasks(): Task[] {
		return Array.from(this.tasks.values());
	}

	/**
	 * The Router's view of its Workers: one per live anchor.
	 *
	 * A Worker has no heartbeat to report — `pi.live` is the record of what it is doing — so the
	 * task's own last update is the closest honest thing to "when did this last move".
	 */
	listWorkers(): WorkerInfo[] {
		const out: WorkerInfo[] = [];
		for (const [taskId, anchorId] of this.anchors) {
			const task = this.tasks.get(taskId);
			out.push({
				id: String(anchorId),
				taskId,
				status: workerStatusOf(task),
				threadIds: this.workerThreads.get(taskId) ?? [],
				lastHeartbeat: task?.updatedAt ?? Date.now(),
			});
		}
		return out;
	}

	/** Snapshot for the Watchdog and for `/healthz`. */
	status(): RouterStatus {
		return {
			turnCount: this.turnCount,
			lastTurnAt: this.lastTurnAt,
			turnInFlightSince: this.turnInFlightSince,
			queueDepth: this.inbox.length,
			draining: this.draining,
			dispatchQueue: this.dispatchQueue.length,
			workers: this.anchors.size,
			tasks: this.tasks.size,
		};
	}

	/** Terminal tasks stay in the store. */
	pruneTasks(keep = 500): number {
		const all = this.listTasks();
		if (all.length <= keep) return 0;
		const removable = all
			.filter((t) => t.status === "done" || t.status === "failed" || t.status === "cancelled")
			.sort((a, b) => a.updatedAt - b.updatedAt);
		const excess = all.length - keep;
		let removed = 0;
		for (const task of removable) {
			if (removed >= excess) break;
			if (this.tasks.delete(task.id)) removed++;
		}
		return removed;
	}

	/** Watchdog hook: abort a hung turn. */
	async abortTurn(reason: string): Promise<void> {
		log.warn("aborting router turn", { reason });
		if (this.turn.originThreadId !== undefined) await this.runs?.abort(this.turn.originThreadId).catch(() => {});
	}

	getTask(taskId: string): Task | undefined {
		return this.tasks.get(taskId);
	}

	/** Re-dispatch a failed/interrupted task with the same inputs. */
	async retryTask(taskId: string): Promise<Task> {
		const task = this.tasks.get(taskId);
		if (!task) throw new Error(`unknown task ${taskId}`);
		return this.dispatchTask({
			title: task.title,
			description: task.description,
			threadId: task.threadId,
			channelId: task.channelId,
			replyTo: task.replyTo,
			fast: task.fast,
		});
	}

	async dispose(): Promise<void> {
		if (this.disposed) return;
		this.disposed = true;
		if (this.drainTimer) clearTimeout(this.drainTimer);
		this.drainTimer = null;
		// An in-flight turn may still touch the store; the Harness is what settles it,
		// and closing it waits for the work it owns.
		if (this.turnInFlightSince > 0 && this.turn.originThreadId !== undefined) {
			await this.runs?.abort(this.turn.originThreadId).catch(() => {});
		}
		await this.runs?.dispose();
	}
}

/** TaskStatus is re-exported for callers that only import the router. */
export type { TaskStatus };

/** A Worker's status, as a person reading the dashboard would say it. */
function workerStatusOf(task: Task | undefined): WorkerInfo["status"] {
	if (task === undefined) return "failed";
	if (task.status === "running") return "busy";
	if (task.status === "queued") return "idle";
	if (task.status === "blocked") return "blocked";
	if (task.status === "failed" || task.status === "cancelled") return "failed";
	return "done";
}
