/**
 * The durable run layer: a real Harness, real tasks and real commits, over a scripted model.
 *
 * Nothing here is a stand-in for scheduling. What is scripted is only what a model would say.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { MemoryStorage, defineTool } from "@earendil-works/pi-durable";
import { defineTool as defineCodingTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { toRunTool } from "../src/run-tools.ts";
import { RunLayer, type RunLayerOptions } from "../src/run.ts";
import { scriptedModels, type ModelScript } from "./helpers/scripted-models.ts";

function open(script: ModelScript, extra: Partial<RunLayerOptions> = {}) {
	const scripted = scriptedModels({ script });
	return {
		scripted,
		layer: RunLayer.open({
			storage: new MemoryStorage(),
			models: scripted.models,
			model: { provider: "scripted", modelId: "scripted-1" },
			...extra,
		}),
	};
}

test("a run answers with one entry, and counts its turns", async () => {
	const { layer, scripted } = open(() => ({ text: "hello there" }));
	const runs = await layer;
	try {
		const result = await runs.run("thread-1", "say hello");
		assert.equal(result.answer, "hello there");
		assert.equal(result.failure, undefined);
		assert.equal(result.steered, false);
		assert.equal(scripted.requests.length, 1);
		// The model was given the input, as the user's message.
		assert.match(scripted.requests[0]?.messages.map((m) => m.text).join("\n") ?? "", /say hello/);
	} finally {
		await runs.dispose();
	}
});

test("a Thread keeps one conversation, so the next input sees the last answer", async () => {
	const { layer, scripted } = open(({ turn }) => ({ text: turn === 1 ? "first" : "second" }));
	const runs = await layer;
	try {
		assert.equal((await runs.run("thread-1", "one")).answer, "first");
		assert.equal((await runs.run("thread-1", "two")).answer, "second");
		// The second request carries the first exchange: one transcript, not a fresh prompt.
		const second = scripted.requests[1]?.messages.map((m) => m.text).join("\n") ?? "";
		assert.match(second, /first/);
		assert.match(second, /two/);
	} finally {
		await runs.dispose();
	}
});

test("two Threads are two conversations that cannot see each other", async () => {
	const { layer, scripted } = open(({ turn }) => ({ text: `answer ${String(turn)}` }));
	const runs = await layer;
	try {
		await runs.run("thread-a", "the otter");
		await runs.run("thread-b", "the badger");
		const forB = scripted.requests[1]?.messages.map((m) => m.text).join("\n") ?? "";
		assert.match(forB, /badger/);
		assert.doesNotMatch(forB, /otter/);
	} finally {
		await runs.dispose();
	}
});

test("a tool call is a turn, and the answer after it is the one the run reports", async () => {
	const echo = defineTool({
		name: "echo",
		description: "Say the text back",
		parameters: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
		async execute(args) {
			const text = (args as { text?: string }).text ?? "";
			return { output: [{ type: "text" as const, text: `echoed: ${text}` }] };
		},
	});
	const { layer, scripted } = open(
		({ turn }) => (turn === 1 ? { toolCalls: [{ name: "echo", arguments: { text: "hi" } }] } : { text: "done" }),
		{ tools: [echo] },
	);
	const runs = await layer;
	try {
		const result = await runs.run("thread-1", "use the tool");
		assert.equal(result.answer, "done");
		// Two requests is two turns: a tool round, then the answer.
		assert.equal(scripted.requests.length, 2);
	} finally {
		await runs.dispose();
	}
});

test("a run that fails reports why, rather than a stitched answer", async () => {
	const { layer } = open(() => ({ text: "never" }), {});
	const runs = await layer;
	try {
		// A model that errors: the run ends unanswered, and the reason is the library's.
		const failing = await RunLayer.open({
			storage: new MemoryStorage(),
			models: scriptedModels({ script: () => ({ text: "x" }), failOn: 1 }).models,
			model: { provider: "scripted", modelId: "scripted-1" },
		});
		const result = await failing.run("thread-1", "break");
		assert.equal(result.failure !== undefined, true);
		assert.equal(typeof result.answer, "string");
		await failing.dispose();
	} finally {
		await runs.dispose();
	}
});

test("abort stops a run, and the layer survives it", async () => {
	const { layer } = open(() => ({ text: "slow" }));
	const runs = await layer;
	try {
		await runs.run("thread-1", "one");
		await runs.abort("thread-1");
		// A thread with no conversation is not an error.
		await runs.abort("never-seen");
		assert.equal((await runs.run("thread-1", "two")).answer, "slow");
	} finally {
		await runs.dispose();
	}
});

test("live state says a Thread is busy while its run works, and not after", async () => {
	const { layer } = open(() => ({ text: "quick" }));
	const runs = await layer;
	try {
		assert.equal(await runs.live("thread-1"), undefined, "no conversation yet is not busy");
		await runs.run("thread-1", "hello");
		const live = await runs.live("thread-1");
		assert.equal(live?.run, undefined, "an answered run is not running");
	} finally {
		await runs.dispose();
	}
});

// ---------------------------------------------------------------------------
// The tools a Router already has, inside a durable run
// ---------------------------------------------------------------------------

test("a coding-agent tool runs inside a run, and a refusal is a result the model reads", async () => {
	const calls: string[] = [];
	const tool = toRunTool(
		defineCodingTool({
			name: "dispatch_task",
			label: "Dispatch a task",
			description: "Start work",
			parameters: Type.Object({ title: Type.String() }),
			async execute(_id, params) {
				calls.push(params.title);
				return { content: [{ type: "text" as const, text: `dispatched ${params.title}` }], details: {} };
			},
		}),
	);
	const failing = toRunTool(
		defineCodingTool({
			name: "explode",
			label: "Explode",
			description: "Always fails",
			parameters: Type.Object({}),
			async execute(): Promise<never> {
				throw new Error("the hand refused this");
			},
		}),
	);
	const { layer, scripted } = open(
		({ turn }) =>
			turn === 1
				? { toolCalls: [{ name: "dispatch_task", arguments: { title: "fix the build" } }] }
				: turn === 2
					? { toolCalls: [{ name: "explode", arguments: {} }] }
					: { text: "both done" },
		{ tools: [tool, failing] },
	);
	const runs = await layer;
	try {
		const result = await runs.run("thread-1", "do both");
		assert.equal(result.answer, "both done");
		assert.deepEqual(calls, ["fix the build"], "the tool really ran, with the arguments the model gave");
		// A thrown error is a tool result, not a lost turn: the run carried on to a third request.
		assert.equal(scripted.requests.length, 3);
		assert.match(scripted.requests[2]?.messages.map((m) => m.text).join("\n") ?? "", /the hand refused this/);
	} finally {
		await runs.dispose();
	}
});
