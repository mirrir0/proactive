/**
 * The tools a Worker uses to speak to the Router: handing an event back, dropping a subscription,
 * messaging another agent, stopping a check, and asking one to run.
 *
 * There is no protocol any more. A Worker is a conversation in the same process, so each tool
 * resolves *which* task it is from the conversation's `mir.task` and calls `WorkerControls` — the
 * Router, behind an interface narrow enough that a test can see the call without one.
 */

import { defineDoc, defineTool, type ToolExecutionApi, type ToolRegistration } from "@earendil-works/pi-durable";
import { obj, opt, str } from "@earendil-works/pi-schema";
import { TaskDoc } from "./worker-task.ts";

/** Chord's `Context`, taken from the tool API rather than imported from chord. */
type Context = Parameters<ToolRegistration["execute"]>[2];

/**
 * The event a Worker is currently being handed, so `release_event` can name it. Written by the
 * Router on the pass-through path, which is the only path that delivers an event outside a run.
 */
export const EventDoc = defineDoc<{ eventId: string; threadId: string }>({
	kind: "mir.event",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "current",
	initial: () => ({ eventId: "", threadId: "" }),
	checkpointWhen: () => false,
});

/** What the Worker tools may ask of the Router. Implemented by the Router; faked in a test. */
export interface WorkerControls {
	/** Hand the current follow-up event back. False when there is none. */
	release(taskId: string, eventId: string, reason: string): boolean;
	unsubscribe(taskId: string, threadId: string, reason?: string): void;
	message(fromTaskId: string, to: string, text: string): Promise<{ ok: boolean; error?: string }>;
	stopChild(taskId: string, targetTaskId: string): Promise<{ ok: boolean; error?: string }>;
	dispatchChild(
		parentTaskId: string,
		input: { title: string; description: string; instructions?: string },
	): Promise<{ ok: boolean; text: string }>;
}

/** Which task this conversation is, and whether it is shallow enough to dispatch a check. */
async function taskOf(api: ToolExecutionApi, context: Context): Promise<{ taskId: string; canDispatch: boolean }> {
	const doc = await api.snapshot(TaskDoc, api.conversationId, context);
	return { taskId: doc?.taskId ?? "", canDispatch: (doc?.depth ?? 1) === 0 };
}

/** Every control tool a Worker may have. `dispatch_task` and `stop_task` are only for a shallow one. */
export function createWorkerTools(controls: WorkerControls): ToolRegistration[] {
	const tools: ToolRegistration[] = [
		defineTool({
			name: "release_event",
			description:
				"Hand the follow-up event you are currently handling back to the Router because it is not part of your task. " +
				"Use this instead of answering something outside your task.",
			parameters: obj({ reason: str({ description: "Why this event is not yours." }) }),
			execute: async (args, api, context) => {
				const me = await taskOf(api, context);
				const event = await api.snapshot(EventDoc, api.conversationId, context);
				const released = controls.release(me.taskId, event?.eventId ?? "", args.reason);
				return {
					output: [
						{
							type: "text",
							text: released
								? "released: the Router will decide what to do with it"
								: "nothing to release (this turn is not a follow-up event)",
						},
					],
					details: { released },
				};
			},
		}),
		defineTool({
			name: "unsubscribe_thread",
			description:
				"Stop receiving follow-up events from one of your threads. Use when the thread has moved on from your task.",
			parameters: obj({
				thread: str({ description: "Thread id to stop following." }),
				reason: opt(str({ description: "Why." })),
			}),
			execute: async (args, api, context) => {
				const me = await taskOf(api, context);
				controls.unsubscribe(me.taskId, args.thread, args.reason);
				return {
					output: [{ type: "text", text: `asked the Router to unsubscribe from ${args.thread}` }],
					details: { thread: args.thread },
				};
			},
		}),
		defineTool({
			name: "message",
			description: [
				'A note to the agent that dispatched you (`to: "parent"`) or to a check you dispatched (its task id).',
				"It is read at the other agent's next turn boundary, never mid-turn, so it is for what they should know — not a way to interrupt them.",
				"Use it when the answer changes what they should do: the check is failing for a reason outside its brief, or the parent's instruction no longer matches what you found.",
			].join("\n"),
			parameters: obj({
				to: str({ description: '"parent", or a task id of a check you dispatched.' }),
				text: str({ description: "What they should know, in one or two sentences." }),
			}),
			execute: async (args, api, context) => {
				const me = await taskOf(api, context);
				const result = await controls.message(me.taskId, args.to, args.text);
				return {
					output: [{ type: "text", text: result.ok ? `sent to ${args.to}` : `could not send: ${result.error ?? "unknown"}` }],
					details: { to: args.to, ok: result.ok },
					...(result.ok ? {} : { isError: true }),
				};
			},
		}),
	];

	// Both are refused by the task document when the caller is itself a check: depth stops at one.
	tools.push(
			defineTool({
				name: "stop_task",
				description: [
					"Stop one of your own checks — the ones `dispatch_task` returned a task id for.",
					"Use it when a check is clearly going the wrong way, or has been running long enough that its answer will arrive too late to matter. You cannot stop anything you did not dispatch.",
				].join("\n"),
				parameters: obj({ task_id: str({ description: "The task id of the check to stop." }) }),
				execute: async (args, api, context) => {
					const me = await taskOf(api, context);
					const result = await controls.stopChild(me.taskId, args.task_id);
					return {
						output: [
							{
								type: "text",
								text: result.ok ? `stopped ${args.task_id}` : `could not stop it: ${result.error ?? "unknown"}`,
							},
						],
						details: { taskId: args.task_id, ok: result.ok },
						...(result.ok ? {} : { isError: true }),
					};
				},
			}),
			defineTool({
				name: "dispatch_task",
				description: [
					"Run one independent check in a subagent and wait for its conclusion.",
					"The `subagents` skill says when the work divides and how to write the brief — read it before you split anything.",
					"The result is that subagent's conclusion, written for you rather than for a person.",
				].join("\n"),
				parameters: obj({
					title: str({ description: "Short title: what this check is." }),
					description: str({ description: "What this check is for, in one sentence." }),
					instructions: opt(
						str({
							description:
								"The brief the check is told: which files, what to decide, what to report. Omit when the description says everything.",
						}),
					),
				}),
				execute: async (args, api, context) => {
					const me = await taskOf(api, context);
					if (!me.canDispatch) {
						return {
							output: [{ type: "text", text: "a check cannot dispatch a check: one level is the depth" }],
							details: { title: args.title, ok: false },
							isError: true,
						};
					}
					const result = await controls.dispatchChild(me.taskId, {
						title: args.title,
						description: args.description,
						...(args.instructions === undefined ? {} : { instructions: args.instructions }),
					});
					return {
						output: [{ type: "text", text: result.text }],
						details: { title: args.title, ok: result.ok },
						...(result.ok ? {} : { isError: true }),
					};
				},
			}),
	);

	return tools;
}
