/**
 * Which hand a conversation's files are on, as committed state, and the environment that follows
 * from it.
 *
 * A Worker runs on a hand because its conversation says so — not because a process was spawned
 * with a spec file (ADR 0008). The Harness asks for an environment once per conversation, so this
 * is the one place that answers "where do this conversation's files live", and an empty answer is
 * a conversation with no files rather than an error.
 */

import {
	defineDoc,
	type ConversationId,
	type EnvTarget,
	type HarnessOptions,
} from "@earendil-works/pi-durable";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import type { HandTransport } from "./hands/env.ts";
import { HandExecutionEnv } from "./hands/env.ts";

/** Chord's `Context`, taken from the hook it is passed to rather than imported from chord. */
type Context = Parameters<NonNullable<HarnessOptions["env"]>>[1];

/** Where this conversation's files are. Empty means there is no hand, so a file tool has nothing to reach. */
export type HandState = {
	/** The hand's id, as the hub names it. */
	endpointId: string;
	/** Where its roots begin, which is also the conversation's `cwd`. */
	root: string;
};

export const HandDoc = defineDoc<HandState>({
	kind: "mir.hand",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "current",
	initial: () => ({ endpointId: "", root: "" }),
	checkpointWhen: () => false,
});

/**
 * The environment for one conversation: a hand, or nothing.
 *
 * `target.read` is the Harness's own reader, so the document is read inside the call that needs
 * it and a hand that was assigned mid-run applies from the next use.
 */
export async function handEnvFor(
	target: Pick<EnvTarget, "conversationId" | "read">,
	transport: HandTransport,
	context: Context,
	signal?: AbortSignal,
): Promise<ExecutionEnv | undefined> {
	const doc = await target.read.snapshot(HandDoc, target.conversationId as ConversationId, context);
	if (doc === undefined || doc.endpointId === "" || doc.root === "") return undefined;
	return new HandExecutionEnv({
		endpointId: doc.endpointId,
		cwd: doc.root,
		transport,
		...(signal === undefined ? {} : { signal }),
	});
}
