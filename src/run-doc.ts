/**
 * What one run has said and done, as committed conversation state.
 *
 * The rule is per **run**; a document is per **conversation**. So the document carries the run it
 * belongs to, and a new run — a new task id — makes the old state stop applying without anything
 * having to reset it. That is what makes a refusal survive a restart: the answer it refuses is
 * still refused after a crash, because both the fact and the reason are committed.
 */

import { LiveDoc, defineDoc, type Conversation, type ToolExecutionApi } from "@earendil-works/pi-durable";
import { replyVerdict, type ReplyVerdict } from "./run-rules.ts";

/** Chord's `Context`, taken from the tool API rather than imported. */
type Context = Parameters<ToolExecutionApi["commit"]>[1];

export type RunState = {
	replied: boolean;
	dispatched: string[];
	stopped: boolean;
};

/**
 * The run a live state belongs to. `run.taskId` is the *generation* task, and a run hands over to a
 * new generation every turn — so it changes mid-run. `run.inputs` is placed once and moves with the
 * handover, which is what makes it the run's identity.
 */
export function runKeyOf(live: { run?: { inputs: readonly unknown[] } } | undefined): string {
	return live?.run === undefined ? "" : live.run.inputs.map(String).join(",");
}

export const RunDoc = defineDoc<RunState & { runId: string }>({
	kind: "mir.run",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({ runId: "", replied: false, dispatched: [], stopped: false }),
	checkpointWhen: () => false,
});

/** What this run has done so far. A document from an earlier run reads as a fresh one. */
export async function runStateOf(api: ToolExecutionApi, context: Context): Promise<RunState & { runId: string }> {
	const live = await api.snapshot(LiveDoc, api.conversationId, context);
	const runId = runKeyOf(live);
	const doc = await api.snapshot(RunDoc, api.conversationId, context);
	if (doc === undefined || doc.runId !== runId) return { runId, replied: false, dispatched: [], stopped: false };
	return { runId, replied: doc.replied, dispatched: [...doc.dispatched], stopped: doc.stopped };
}

/** Record a fact about this run, in the same commit as the call that established it. */
export async function markRun(
	api: ToolExecutionApi,
	context: Context,
	change: Partial<RunState>,
): Promise<void> {
	const state = await runStateOf(api, context);
	await api.commit(async (tx) => {
		const doc = await tx.doc(RunDoc, api.conversationId);
		doc.runId = state.runId;
		doc.replied = change.replied ?? state.replied;
		doc.dispatched = change.dispatched ?? state.dispatched;
		doc.stopped = change.stopped ?? state.stopped;
	}, context);
}

/** May this run reply? The verdict, read from committed state. */
export async function replyRefusal(api: ToolExecutionApi, context: Context): Promise<ReplyVerdict> {
	return replyVerdict(await runStateOf(api, context));
}

/** Record that the run was stopped. From the layer rather than a tool, which has no `api` here. */
export async function markStopped(conversation: Conversation, runId: string, context: Context): Promise<void> {
	await conversation.commit(async (tx) => {
		const doc = await tx.doc(RunDoc, conversation.id);
		doc.runId = runId;
		doc.stopped = true;
	}, context);
}
