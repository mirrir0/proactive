/**
 * A pi-coding-agent tool as a pi-durable one, so the tools the Router and the Workers already
 * have run inside a durable run instead of inside a session.
 *
 * This is a translation, not a rewrite: both shapes take a JSON Schema (a TypeBox schema is one
 * at runtime) and both return content blocks for the model. What changes is who calls `execute`
 * and how a failure is expressed — the durable side wants a result with `isError`, because a
 * thrown error becomes a tool result the model reads rather than a lost turn.
 *
 * The descriptions are the agent surface and are passed through untouched. A tool that needs the
 * coding agent's execution context cannot be adapted; none of this system's do.
 */

import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { ToolExecutionApi, ToolRegistration } from "@earendil-works/pi-durable";
import { metrics } from "./telemetry.ts";
import { markRun, replyRefusal, runStateOf } from "./run-doc.ts";

/** Chord's `Context`, taken from the tool API rather than imported. */
type Context = Parameters<ToolExecutionApi["commit"]>[1];

/**
 * What a call must establish before and after it runs, in the run's committed state. A refusal is
 * a result the model reads, not a thrown error: the durable side records the call's intent before
 * it executes, so a throw would end the call with an error it cannot explain.
 */
export interface ToolGuard {
	before?(args: unknown, api: ToolExecutionApi, context: Context): Promise<string | undefined>;
	after?(args: unknown, api: ToolExecutionApi, context: Context, details: unknown): Promise<void>;
}

/** One tool, as a durable run registers it. */
export function toRunTool(definition: ToolDefinition, guard?: ToolGuard): ToolRegistration {
	return {
		name: definition.name,
		description: definition.description,
		parameters: definition.parameters as unknown as object,
		async execute(args, api, context) {
			try {
				const refusal = await guard?.before?.(args, api, context);
				if (refusal !== undefined) return { output: [{ type: "text" as const, text: refusal }], isError: true };
				// The coding agent's context is unused by every tool here: they close over the layer
				// that built them, which is what makes them testable without a session.
				const result = await definition.execute(api.callId, args as never, undefined, undefined, undefined as never);
				await guard?.after?.(args, api, context, result.details);
				return {
					output: result.content as never,
					details: (result.details ?? {}) as never,
				};
			} catch (err) {
				// A refusal the model must read, not a lost turn: the durable side records the intent
				// before `execute` runs, so a throw would end the call with an error it cannot explain.
				return {
					output: [{ type: "text" as const, text: (err as Error).message }],
					isError: true,
				};
			}
		},
	};
}

export function toRunTools(definitions: readonly ToolDefinition[]): ToolRegistration[] {
	return definitions.map((definition) => toRunTool(definition, guardFor(definition.name)));
}

/** A reply tool is `respond_<channelId>`: the channels own their names, so this is the prefix they share. */
const REPLY_PREFIX = "respond_";

function guardFor(name: string): ToolGuard | undefined {
	if (name.startsWith(REPLY_PREFIX)) return REPLY_GUARD;
	if (name === "dispatch_task") return DISPATCH_GUARD;
	return undefined;
}

/** One reply per run, and a dispatch is its own acknowledgement: both read from committed state. */
const REPLY_GUARD: ToolGuard = {
	async before(_args, api, context) {
		const verdict = await replyRefusal(api, context);
		if (verdict.ok) return undefined;
		metrics.counter("mir_router_replies_refused_total", 1, { reason: verdict.code });
		return verdict.reason;
	},
	async after(_args, api, context) {
		await markRun(api, context, { replied: true });
	},
};

/** A dispatch into a stopped run is refused, and a dispatch is recorded so a reply cannot follow it. */
const DISPATCH_GUARD: ToolGuard = {
	async before(_args, api, context) {
		const state = await runStateOf(api, context);
		return state.stopped ? "The person stopped this. Do not dispatch, and do not answer — say nothing." : undefined;
	},
	async after(_args, api, context, details) {
		const taskId = (details as { taskId?: unknown } | null)?.taskId;
		if (typeof taskId !== "string") return;
		const state = await runStateOf(api, context);
		await markRun(api, context, { dispatched: [...state.dispatched, taskId] });
	},
};
