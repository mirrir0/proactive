/**
 * A conversation's files are on the hand its `mir.hand` names, and a conversation with none has
 * no files — which is a value, not an error.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { handEnvFor, type HandState } from "../src/hand-doc.ts";
import type { HandTransport } from "../src/hands/env.ts";

const transport: HandTransport = {
	async call(call) {
		return { ok: true, durationMs: 1, endpointId: call.endpointId ?? "space:test" };
	},
};

/** The Harness's document reader, as far as this module uses it. */
function readerOf(doc: HandState | undefined) {
	return { snapshot: async () => doc } as never;
}

const target = (doc: HandState | undefined) => ({
	conversationId: "conv-1" as never,
	read: readerOf(doc),
});

test("hand env: a conversation that names a hand runs on it, rooted where the hand says", async () => {
	const env = await handEnvFor(target({ endpointId: "space:ano", root: "/srv/ano/files" }), transport, {} as never);
	assert.equal(env?.id, "hand:space:ano");
	assert.equal(env?.cwd, "/srv/ano/files");
});

test("hand env: no document, or an empty one, is a conversation with no files", async () => {
	assert.equal(await handEnvFor(target(undefined), transport, {} as never), undefined);
	assert.equal(await handEnvFor(target({ endpointId: "", root: "" }), transport, {} as never), undefined);
});

test("hand env: the document is read per use, so a hand assigned later applies", async () => {
	let doc: HandState | undefined;
	const target = {
		conversationId: "conv-1" as never,
		read: { snapshot: async () => doc } as never,
	};
	assert.equal(await handEnvFor(target, transport, {} as never), undefined);
	doc = { endpointId: "space:late", root: "/srv/late" };
	const env = await handEnvFor(target, transport, {} as never);
	assert.equal(env?.id, "hand:space:late");
});
