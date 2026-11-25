/**
 * A Worker as a durable task: a background anchor in the Router's conversation that owns the
 * Worker's own conversation and drives its one run (ADR 0008).
 *
 * The anchor exists for the two things a conversation alone cannot give. It is **background**, so a
 * stop in the Router's chat does not reach the work; and it is a **task**, so a restart resumes it
 * instead of losing it. Everything a Worker *is* — its model, its tools, its instructions, and the
 * hand its files are on — is its conversation's agent, not a process spec.
 *
 * The words are not in the outcome: they are one assistant entry in the child's transcript, and the
 * Router reads them from there. An outcome that also carried them would be a second copy that can
 * disagree with the first.
 */

import {
	configure,
	defineDoc,
	defineTask,
	type ConversationId,
	type ModelRef,
	type TaskRuntime,
	type ToolRegistration,
} from "@earendil-works/pi-durable";
import { HandDoc } from "./hand-doc.ts";

/**
 * The Worker's agent surface: who it is, and what must hold on every turn of its own.
 *
 * Invariants live here rather than in a skill because they must hold on every turn, and a skill is
 * read only when the model asks for it.
 */
export const WORKER_PROMPT = [
	"You are the part of one assistant that does the work.",
	"Your tools are a hand's: a machine with a folder, a policy and a name. What you can read is what that folder holds, and a refusal from the hand is a fact about the machine, not a limitation of the assistant.",
	"You are not talking to the person. Your conclusion is what they will be told, in their assistant's voice, so say what you found and what it means — not what you did.",
].join("\n");

export const WORKER_INVARIANTS: readonly string[] = [
	"Never say you cannot read files: if a read was refused, say what was refused and why, in one sentence, and report what you did find.",
	"Never invent a path. A path comes from the task, or from listing a folder you were given.",
	"Your conclusion is the answer, not a status report: no \"I will now\", no headings, no restating the task.",
];

/**
 * Every tool a Worker can be offered, before the hand's capabilities narrow the set. Declared so a
 * test can hold the skills to it: a skill naming a tool the Worker does not have is an instruction
 * to call nothing.
 */
export const WORKER_TOOL_NAMES = [
	"use_skill",
	"exec",
	"read",
	"write",
	"edit",
	"bash",
	"message",
	"stop_task",
	"dispatch_task",
	"release_event",
	"unsubscribe_thread",
] as const;

/** What the Router hands a dispatch. JSON, because a task's input is stored. */
export interface WorkerTaskInput {
	/** mir's own task id, so the Router finds its row when the anchor settles. */
	taskId: string;
	/** The message that starts the Worker, rendered by `task-message.ts`. */
	brief: string;
	/** The Worker's agent: what it runs with, and where. */
	agent: {
		model: ModelRef;
		/** Tool names, resolved against the registry in the phase that uses them. */
		tools?: readonly string[];
		instructions?: string;
		/** The hand's root, which is also where relative paths begin. */
		cwd?: string;
		maxTurns?: number;
	};
	/** The hand its files are on. Absent: this Worker has no files, and says so. */
	hand?: { endpointId: string; root: string };
	/** 0 for the Router's own dispatch, 1 for a Worker, and nothing below that may dispatch (ADR 0008). */
	depth?: number;
	/** Idempotent across a rerun: the same request id finds the same submission. */
	requestId: string;
}

/** What the anchor leaves behind. */
export interface WorkerTaskResult {
	taskId: string;
	conversationId: ConversationId;
	status: "done" | "failed";
	/** Why it ended without an answer, when it did. */
	reason?: string;
}

export type Checkpoint = { phase: "prepare" } | { phase: "run"; conversationId: ConversationId };

/**
 * Which mir task a conversation is, so a tool running inside it knows whose work it is doing.
 *
 * The tools resolve their own identity from here rather than being closed over it: one registry
 * serves the Router and every Worker, so "who am I" has to be a fact about the conversation.
 */
export const TaskDoc = defineDoc<{ taskId: string; anchorId: string; depth: number }>({
	kind: "mir.task",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "current",
	initial: () => ({ taskId: "", anchorId: "", depth: 0 }),
	checkpointWhen: () => false,
});

type Hooks = Record<never, never>;

export const WorkerTask = defineTask<WorkerTaskInput, Checkpoint, WorkerTaskResult, Hooks>({
	name: "mir.worker",
	version: 1,
	initial: () => ({ phase: "prepare" }),
	phases: {
		prepare: async (task, runtime, context) => {
			await runtime.commit(async (tx) => {
				// The child is the Worker: its own agent, its own hand, its own transcript.
				const child = await tx.createConversation({ ownership: { kind: "task", taskId: runtime.taskId } });
				const tools = toolsNamed(runtime, task.input.agent.tools);
				const agent = task.input.agent;
				await configure(tx, child.id, {
					model: agent.model,
					...(tools === undefined ? {} : { tools }),
					...(agent.instructions === undefined ? {} : { instructions: agent.instructions }),
					...(agent.cwd === undefined ? {} : { cwd: agent.cwd }),
					...(agent.maxTurns === undefined ? {} : { maxTurns: agent.maxTurns }),
				});
				if (task.input.hand !== undefined) {
					const hand = await tx.doc(HandDoc, child.id);
					hand.endpointId = task.input.hand.endpointId;
					hand.root = task.input.hand.root;
				}
				const identity = await tx.doc(TaskDoc, child.id);
				identity.taskId = task.input.taskId;
				identity.anchorId = String(runtime.taskId);
				identity.depth = task.input.depth ?? 1;
				return { status: "running", checkpoint: { phase: "run", conversationId: child.id } };
			}, context);
		},
		run: async (task, runtime, context) => {
			const conversationId = task.state.checkpoint.conversationId;
			const child = await runtime.conversation(conversationId, context);
			if (child === undefined) {
				await runtime.commit(
					() => ({
						status: "terminal",
						outcome: { status: "failed", error: { message: "the worker's conversation is gone" } },
					}),
					context,
				);
				return;
			}
			// The same request id finds the same submission after a crash, so a rerun answers once.
			const submission = await child.submit(
				{ type: "input", content: task.input.brief, requestId: task.input.requestId },
				context,
			);
			const settled = await submission.wait(context);
			const answered = settled.status === "done";
			const reason = answered ? undefined : settled.reason;
			await runtime.commit(
				() => ({
					status: "terminal",
					outcome: {
						status: "completed",
						result: {
							taskId: task.input.taskId,
							conversationId,
							status: answered ? "done" : "failed",
							...(reason === undefined ? {} : { reason }),
						},
					},
				}),
				context,
			);
		},
	},
	abort: async (task, runtime, context) => {
		const checkpoint = task.state.checkpoint;
		if (checkpoint.phase === "run") {
			// The child's own abort: queued inputs withdrawn, its run aborted, and it resolves idle.
			const child = await runtime.conversation(checkpoint.conversationId, context).catch(() => undefined);
			await child?.abort(context).catch(() => {});
		}
		await runtime.commit(
			() => ({ status: "terminal", outcome: { status: "aborted", reason: "stopped" } }),
			context,
		);
	},
});

/**
 * The Worker's own conversation, from an anchor's committed record. This task kind is the only one
 * mir dispatches, so its checkpoint is the only shape this can see; anything else is not ours.
 */
export function workerConversationOf(record: { readonly kind: string; readonly state: unknown }): ConversationId | undefined {
	if (record.kind !== WorkerTask.definition.name) return undefined;
	const state = record.state as { status?: string; checkpoint?: Checkpoint } | undefined;
	const checkpoint = state?.checkpoint;
	return checkpoint?.phase === "run" ? checkpoint.conversationId : undefined;
}

/** The tools a Worker was granted, by name. The last registration of a name wins, as the library resolves it. */
function toolsNamed(
	runtime: TaskRuntime<WorkerTaskInput, Checkpoint, WorkerTaskResult, Hooks>,
	names: readonly string[] | undefined,
): ToolRegistration[] | undefined {
	if (names === undefined) return undefined;
	const byName = new Map<string, ToolRegistration>();
	for (const { tool } of runtime.registry.tools()) byName.set(tool.name, tool);
	return names.flatMap((name) => {
		const tool = byName.get(name);
		return tool === undefined ? [] : [tool];
	});
}
