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
import type { ToolRegistration } from "@earendil-works/pi-durable";

/** One tool, as a durable run registers it. */
export function toRunTool(definition: ToolDefinition): ToolRegistration {
	return {
		name: definition.name,
		description: definition.description,
		parameters: definition.parameters as unknown as object,
		async execute(args, api) {
			try {
				// The coding agent's context is unused by every tool here: they close over the layer
				// that built them, which is what makes them testable without a session.
				const result = await definition.execute(api.callId, args as never, undefined, undefined, undefined as never);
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
	return definitions.map(toRunTool);
}
