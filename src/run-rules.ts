/**
 * What a run may say and do, as a predicate rather than a closure.
 *
 * The rules are small and they are the whole of a run's etiquette: one answer per run, and a
 * dispatch is its own acknowledgement, so neither is announced twice. They lived inside the
 * reply recorder, where they could only be exercised by driving a whole turn; here they are a
 * value a test asserts and a document can hold.
 */

export interface RunSoFar {
	/** It has already answered. */
	replied: boolean;
	/** Tasks it has already dispatched, by id. */
	dispatched: readonly string[];
}

export type ReplyVerdict =
	| { ok: true }
	/** `code` is the metric label, so the two refusals stay countable apart. */
	| { ok: false; code: "second" | "after-dispatch"; reason: string };

/**
 * May this run reply? The refusal is written for the model, not for a log: it says what happened
 * and what to do next, because the model reads it and has to act on it.
 */
export function replyVerdict(state: RunSoFar): ReplyVerdict {
	if (state.replied) {
		return {
			ok: false,
			code: "second",
			reason:
				"You have already replied in this turn. Nothing more is delivered: stop calling tools and end the turn. The person has your words once.",
		};
	}
	if (state.dispatched.length > 0) {
		return {
			ok: false,
			code: "after-dispatch",
			reason:
				"You have already dispatched, and the work is shown in the conversation with its own card. Do not announce it: end the turn and say nothing. The answer arrives when the work does.",
		};
	}
	return { ok: true };
}
