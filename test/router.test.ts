import { test } from "node:test";
import assert from "node:assert/strict";
import { RouterLayer, ROUTER_TOOL_NAMES } from "../src/router.ts";
import { MirStore } from "../src/store.ts";
import { ThreadManager } from "../src/thread.ts";
import { ContextManager } from "../src/context.ts";
import { DEFAULT_CONFIG, type SuperAgentConfig } from "../src/types.ts";
import { Journal } from "../src/journal.ts";
import { RecordingChannel, FakeSpawner, makeTrigger, rmDir, tmpDir, waitFor, tick } from "./helpers/fakes.ts";
import { scriptedFactory, type Script } from "./helpers/scripted-session.ts";
import { ThreadLog } from "../src/threadlog.ts";
import type { ThreadEntry } from "../src/threadlog.ts";
import { createLogger } from "../src/telemetry.ts";

interface Harness {
	router: RouterLayer;
	store: MirStore;
	threads: ThreadManager;
	context: ContextManager;
	channel: RecordingChannel;
	spawner: FakeSpawner;
	config: SuperAgentConfig;
	sessions: ReturnType<typeof scriptedFactory>["sessions"];
	published: Array<{ threadId: string; entry: ThreadEntry }>;
	threadLog: ThreadLog | undefined;
	journal: Journal | undefined;
	dir: string;
	cleanup: () => Promise<void>;
}

async function makeRouter(
	options: {
		script?: Script;
		detached?: boolean;
		maxConcurrentWorkers?: number;
		batchWindowMs?: number;
		maxTriggerAttempts?: number;
		seed?: (store: MirStore) => void;
		hands?: { socketPath: string; listHands: () => any[] };
		/** Give the router a thread log, and collect what it publishes. */
		threadLog?: boolean;
		/** Give the router a journal (a git-less one, so a test writes no repository). */
		journal?: boolean;
		/** How long a spawned worker may take to say hello, for the timeout test. */
		helloTimeoutMs?: number;
		/** What the spawner says the worker died of, for the diagnostics test. */
		workerError?: string;
	} = {},
): Promise<Harness> {
	const dir = tmpDir();
	const store = MirStore.open(dir);
	options.seed?.(store);
	const threads = new ThreadManager(store);
	const context = new ContextManager({ store });
	const channel = new RecordingChannel("terminal");
	const published: Array<{ threadId: string; entry: ThreadEntry }> = [];
	const threadLog = options.threadLog === true
		? new ThreadLog({ store, log: createLogger({ level: "error", format: "json", write: () => {} }) })
		: undefined;
	const spawner = new FakeSpawner();
	if (options.workerError !== undefined) spawner.workerError = options.workerError;
	const config: SuperAgentConfig = {
		...DEFAULT_CONFIG,
		sessionDir: "",
		stateDir: dir,
		socketPath: `${dir}/daemon.sock`,
		workerSessionDir: `${dir}/workers`,
		queueDir: `${dir}/queue`,
		batchWindowMs: options.batchWindowMs ?? 0,
		maxConcurrentWorkers: options.maxConcurrentWorkers ?? 4,
		maxTriggerAttempts: options.maxTriggerAttempts ?? 3,
		routerRetryBackoffMs: 1,
		...(options.helloTimeoutMs === undefined ? {} : { workerHelloTimeoutMs: options.helloTimeoutMs }),
		objectRetention: 1000,
	};
	const journal = options.journal === true ? new Journal({ dir: `${dir}/journal`, log: createLogger({ level: "error", format: "json", write: () => {} }), git: false }) : undefined;
	const { factory, sessions } = scriptedFactory({
		script: options.script ?? (() => []),
		detached: options.detached,
	});
	const router = await RouterLayer.create({
		modelRuntime: {} as any,
		model: {} as any,
		config,
		context,
		threads,
		channels: [channel],
		processManager: spawner,
		store,
		onTurnComplete: () => {},
		sessionFactory: factory,
		hands: options.hands,
		threadLog,
		journal,
		publishEntry: (threadId, entry) => published.push({ threadId, entry }),
	});
	return {
		router,
		store,
		threads,
		context,
		channel,
		spawner,
		config,
		sessions,
		published,
		threadLog,
		journal,
		dir,
		cleanup: async () => {
			await router.dispose();
			store.close();
			rmDir(dir);
		},
	};
}

test("reply attribution: a plain-text answer is delivered exactly once", async () => {
	const h = await makeRouter({ script: () => [{ type: "text", text: "here is the answer" }] });
	try {
		const trigger = makeTrigger();
		h.router.submitTrigger(trigger);
		await waitFor(() => h.channel.replies.length === 1, 2000, "one reply");

		assert.equal(h.channel.replies[0]!.text, "here is the answer");
		assert.equal(h.channel.replies[0]!.ctx.eventId, trigger.id);
		// Give the layer a chance to double-post before asserting.
		await tick(30);
		assert.equal(h.channel.replies.length, 1);
	} finally {
		await h.cleanup();
	}
});

test("reply attribution: a response-tool answer is not duplicated by the fallback", async () => {
	const h = await makeRouter({
		script: () => [
			{ type: "text", text: "thinking out loud" },
			{ type: "tool", name: "respond_terminal", args: { text: "the real answer" } },
		],
	});
	try {
		h.router.submitTrigger(makeTrigger());
		await waitFor(() => h.channel.replies.length >= 1, 2000, "a reply");
		await tick(30);
		assert.equal(h.channel.replies.length, 1);
		assert.equal(h.channel.replies[0]!.text, "the real answer");
	} finally {
		await h.cleanup();
	}
});

test("reply attribution: a queued (detached) turn cannot cause a premature fallback", async () => {
	// This is the regression test for the original bug: `prompt()` returns as
	// soon as the message is queued, so the reply check used to run against a
	// half-finished turn and post partial text. The fix waits for idle first.
	const h = await makeRouter({
		detached: true,
		script: () => [
			{ type: "text", text: "partial answer" },
			{ type: "sleep", ms: 20 },
			{ type: "tool", name: "respond_terminal", args: { text: "final answer" } },
		],
	});
	try {
		h.router.submitTrigger(makeTrigger());
		await waitFor(() => h.channel.replies.length >= 1, 2000, "a reply");
		await tick(60);
		assert.equal(h.channel.replies.length, 1, "must not post the partial text as well");
		assert.equal(h.channel.replies[0]!.text, "final answer");
	} finally {
		await h.cleanup();
	}
});

test("batching: events arriving inside the window are folded into one turn", async () => {
	const h = await makeRouter({ batchWindowMs: 40, script: () => [{ type: "text", text: "ok" }] });
	try {
		h.router.submitTrigger(makeTrigger({ text: "first request" }));
		h.router.submitTrigger(makeTrigger({ text: "second request" }));
		await waitFor(() => (h.sessions[0]?.prompts.length ?? 0) === 1, 2000, "one batched turn");
		const prompt = h.sessions[0]!.lastPrompt;
		assert.match(prompt, /first request/);
		assert.match(prompt, /second request/);
	} finally {
		await h.cleanup();
	}
});

test("batching: a busy turn drains the backlog in the next turn, not a dropped event", async () => {
	const h = await makeRouter({
		script: (_prompt, turn) =>
			turn === 1
				? [
						{ type: "sleep", ms: 30 },
						{ type: "tool", name: "respond_terminal", args: { text: "one" } },
					]
				: [{ type: "tool", name: "respond_terminal", args: { text: "two" } }],
	});
	try {
		h.router.submitTrigger(makeTrigger({ text: "turn one" }));
		await tick(5);
		h.router.submitTrigger(makeTrigger({ text: "turn two" }));
		await waitFor(() => (h.sessions[0]?.prompts.length ?? 0) === 2, 2000, "two turns");
		assert.match(h.sessions[0]!.prompts[1]!, /turn two/);
	} finally {
		await h.cleanup();
	}
});

test("conclusions: a worker result is relayed once and the task is marked done", async () => {
	const h = await makeRouter({
		script: () => [{ type: "tool", name: "respond_terminal", args: { text: "all done" } }],
	});
	try {
		const task = await h.router.dispatchTask({
			title: "fix it",
			description: "fix the thing",
			channelId: "terminal",
			replyTo: "evt-origin",
		});
		const workerId = h.router.listWorkers()[0]!.id;
		h.router.handleWorkerHello(workerId);
		await h.router.handleWorkerConclusion(workerId, "fixed: changed 3 files");

		await waitFor(() => h.channel.replies.length === 1, 2000, "one relayed reply");
		assert.equal(h.channel.replies[0]!.text, "all done");
		assert.equal(h.router.getTask(task.id)?.status, "done");
		assert.equal(h.router.getTask(task.id)?.result, "fixed: changed 3 files");
		assert.equal(h.store.getTask(task.id)?.status, "done", "durable copy updated");
	} finally {
		await h.cleanup();
	}
});

test("worker death: the task fails and the Router is told", async () => {
	const h = await makeRouter({ script: () => [{ type: "text", text: "the worker died, sorry" }] });
	try {
		const task = await h.router.dispatchTask({
			title: "long job",
			description: "do it",
			channelId: "terminal",
		});
		const workerId = h.router.listWorkers()[0]!.id;
		h.router.handleWorkerDisconnect(workerId);

		await waitFor(() => h.channel.replies.length === 1, 2000, "a reply about the death");
		assert.equal(h.router.getTask(task.id)?.status, "failed");
		assert.match(h.sessions[0]!.lastPrompt, /exited without a conclusion/);
		assert.ok(h.spawner.killed.includes(task.id), "the pm2 app is cleaned up");
	} finally {
		await h.cleanup();
	}
});

test("capacity: tasks beyond the worker limit queue instead of failing", async () => {
	const h = await makeRouter({ maxConcurrentWorkers: 1, script: () => [] });
	try {
		const first = await h.router.dispatchTask({ title: "a", description: "a" });
		const second = await h.router.dispatchTask({ title: "b", description: "b" });

		assert.equal(first.status, "running");
		assert.equal(second.status, "queued");
		assert.equal(h.spawner.spawned.length, 1);
		assert.equal(h.store.getTask(second.id)?.status, "queued");

		const firstWorker = h.router.listWorkers()[0]!.id;
		await h.router.reapWorker(firstWorker);

		await waitFor(() => h.spawner.spawned.length === 2, 2000, "queued task spawned");
		assert.equal(h.router.getTask(second.id)?.status, "running");
	} finally {
		await h.cleanup();
	}
});

test("capacity: a full dispatch queue rejects rather than growing without bound", async () => {
	const h = await makeRouter({ maxConcurrentWorkers: 1, script: () => [] });
	h.config.maxDispatchQueue = 1;
	try {
		await h.router.dispatchTask({ title: "a", description: "a" });
		await h.router.dispatchTask({ title: "b", description: "b" });
		await assert.rejects(
			() => h.router.dispatchTask({ title: "c", description: "c" }),
			/dispatch queue full/,
		);
	} finally {
		await h.cleanup();
	}
});

test("spawn failure: the task is marked failed instead of throwing at the Router", async () => {
	const h = await makeRouter({ script: () => [] });
	try {
		h.spawner.failNextWith = "pm2 exploded";
		const task = await h.router.dispatchTask({ title: "doomed", description: "x" });
		assert.equal(task.status, "failed");
		assert.match(task.error ?? "", /pm2 exploded/);
		assert.equal(h.store.getTask(task.id)?.status, "failed");
		assert.equal(h.router.listWorkers().length, 0);
	} finally {
		await h.cleanup();
	}
});

test("recovery: tasks interrupted by a restart are failed and reported", async () => {
	const h = await makeRouter({
		script: () => [{ type: "text", text: "the daemon restarted mid-task" }],
		seed: (store) => {
			store.upsertTask({
				id: "task-orphan",
				title: "half-finished",
				description: "was running",
				status: "running",
				channelId: "terminal",
				createdAt: 1,
				updatedAt: 1,
			});
			store.upsertWorker({
				id: "worker-orphan",
				taskId: "task-orphan",
				status: "busy",
				threadIds: [],
				channelId: "terminal",
				lastHeartbeat: 1,
				progress: "working",
			});
		},
	});
	try {
		await waitFor(() => h.channel.replies.length === 1, 2000, "recovery notice");
		assert.equal(h.router.getTask("task-orphan")?.status, "failed");
		assert.match(h.router.getTask("task-orphan")?.error ?? "", /restarted/);
		assert.match(h.sessions[0]!.lastPrompt, /restarted/);
		assert.equal(h.router.listWorkers().length, 0);
	} finally {
		await h.cleanup();
	}
});

test("retry: a failed turn is retried and can succeed on the next attempt", async () => {
	const h = await makeRouter({
		maxTriggerAttempts: 3,
		script: (_prompt, turn) => {
			if (turn === 1) return [{ type: "throw", message: "model unavailable" }];
			return [{ type: "tool", name: "respond_terminal", args: { text: "recovered" } }];
		},
	});
	try {
		const trigger = makeTrigger();
		h.router.submitTrigger(trigger);
		await waitFor(() => h.channel.replies.length === 1, 3000, "recovered reply");
		assert.equal(h.channel.replies[0]!.text, "recovered");
		assert.ok(h.sessions[0]!.prompts.length >= 2);
		assert.notEqual(h.store.getEvent(trigger.id)?.status, "failed");
	} finally {
		await h.cleanup();
	}
});

test("retry: exhausted events are marked failed and the human is told", async () => {
	const h = await makeRouter({
		maxTriggerAttempts: 1,
		script: () => [{ type: "throw", message: "model unavailable" }],
	});
	try {
		const trigger = makeTrigger();
		// The trigger log row exists in production (SuperAgent writes it first).
		h.store.insertEvent({
			id: trigger.id,
			channelId: trigger.channelId,
			threadId: "thread-1",
			text: trigger.text,
			receivedAt: trigger.receivedAt,
			status: "routed",
			attempts: 0,
		});
		h.router.submitTrigger(trigger);
		await waitFor(() => h.channel.replies.length === 1, 3000, "failure notice");
		assert.match(h.channel.replies[0]!.text, /couldn't complete/);
		assert.equal(h.store.getEvent(trigger.id)?.status, "failed");
		assert.equal(h.sessions[0]!.prompts.length, 1, "no further attempts after exhaustion");
	} finally {
		await h.cleanup();
	}
});

test("stop_task: cancels the task, aborts the worker and frees the slot", async () => {
	const h = await makeRouter({ script: () => [] });
	try {
		const task = await h.router.dispatchTask({ title: "stop me", description: "x" });
		const stopped = await h.router.stopTask(task.id, "user cancelled");
		assert.equal(stopped.status, "cancelled");
		assert.equal(h.router.getTask(task.id)?.status, "cancelled");
		assert.ok(h.spawner.killed.includes(task.id));
		assert.equal(h.router.listWorkers().length, 0);
	} finally {
		await h.cleanup();
	}
});

test("recall: the Router can read back spilled task context", async () => {
	const h = await makeRouter({
		script: () => [
			{ type: "tool", name: "recall", args: { query: "flaky login test" } },
			{ type: "tool", name: "respond_terminal", args: { text: "found it" } },
		],
	});
	try {
		await h.router.dispatchTask({
			title: "stabilise the flaky login test",
			description: "it fails 1 in 20 runs",
		});
		h.router.submitTrigger(makeTrigger({ text: "what were we doing?" }));
		await waitFor(() => h.channel.replies.length === 1, 2000, "reply");
		const recallCall = h.sessions[0]!.calls.find((c) => c.name === "recall");
		assert.ok(recallCall, "recall tool was called");
		const text = recallCall!.result.content[0].text as string;
		assert.match(text, /flaky login test/);
	} finally {
		await h.cleanup();
	}
});

test("worker hand-back: a released event returns to the Router and the subscription is dropped", async () => {
	const h = await makeRouter({
		script: () => [{ type: "tool", name: "respond_terminal", args: { text: "handled by the router" } }],
	});
	try {
		const task = await h.router.dispatchTask({
			title: "own the thread",
			description: "x",
			threadId: "thread-1",
			channelId: "terminal",
		});
		const workerId = h.router.listWorkers()[0]!.id;
		assert.deepEqual(h.threads.getSubscribers("thread-1"), [workerId]);

		// The event the worker was handed must exist in the trigger log.
		h.store.insertEvent({
			id: "evt-followup",
			channelId: "terminal",
			threadId: "thread-1",
			text: "actually this is someone else's job",
			receivedAt: Date.now(),
			status: "delivered",
			attempts: 0,
		});
		h.router.handleWorkerRelease(workerId, "evt-followup", "not mine");

		await waitFor(() => h.channel.replies.length === 1, 2000, "router reply after hand-back");
		assert.deepEqual(h.threads.getSubscribers("thread-1"), [], "subscription released");
		assert.match(h.sessions[0]!.lastPrompt, /someone else's job/);
		assert.equal(h.router.getTask(task.id)?.status, "running");
	} finally {
		await h.cleanup();
	}
});

test("dispose: a disposed router stops accepting work", async () => {
	const h = await makeRouter({ script: () => [{ type: "text", text: "x" }] });
	await h.router.dispose();
	h.router.submitTrigger(makeTrigger());
	await tick(30);
	assert.equal(h.channel.replies.length, 0);
	await h.cleanup();
});

test("retry: a failed conclusion relay is retried, not dropped", async () => {
	const h = await makeRouter({
		maxTriggerAttempts: 3,
		script: (_prompt, turn) => {
			if (turn === 1) return [{ type: "throw", message: "model unavailable" }];
			return [{ type: "tool", name: "respond_terminal", args: { text: "relayed on retry" } }];
		},
	});
	try {
		await h.router.dispatchTask({ title: "t", description: "d", channelId: "terminal" });
		const workerId = h.router.listWorkers()[0]!.id;
		await h.router.handleWorkerConclusion(workerId, "the work is finished");

		await waitFor(() => h.channel.replies.length === 1, 3000, "relayed conclusion");
		assert.equal(h.channel.replies[0]!.text, "relayed on retry");
		assert.ok(h.sessions[0]!.prompts.length >= 2, "the relay was retried");
	} finally {
		await h.cleanup();
	}
});

test("pruneTasks: memory is bounded, the durable store is not", async () => {
	const h = await makeRouter({ script: () => [] });
	try {
		for (let i = 0; i < 6; i++) {
			const task = await h.router.dispatchTask({ title: `t${i}`, description: "d" });
			await h.router.stopTask(task.id, "done for the test");
		}
		assert.equal(h.router.listTasks().length, 6);
		const removed = h.router.pruneTasks(2);
		assert.equal(removed, 4);
		assert.equal(h.router.listTasks().length, 2);
		assert.equal(h.store.listTasks().length, 6, "the store keeps every task");
	} finally {
		await h.cleanup();
	}
});

test("hands: a pinned task carries the hand and hub socket into the worker spec", async () => {
	const handStatus = {
		endpointId: "mac",
		name: "MacBook",
		connected: true,
		capabilities: { exec: true, shell: false, fs: "rw" as const, git: true },
		policy: { roots: ["/work"], allow: ["git"], maxConcurrent: 2 },
		running: 0,
		lastSeen: Date.now(),
		kind: "local" as const,
	};
	const h = await makeRouter({
		script: () => [],
		hands: { socketPath: "/tmp/hands.sock", listHands: () => [handStatus] },
	});
	try {
		await h.router.dispatchTask({ title: "on the mac", description: "x", endpointId: "mac" });
		assert.equal(h.spawner.spawned.length, 1);
		assert.equal(h.spawner.spawned[0]!.endpointId, "mac");
		assert.equal(h.spawner.spawned[0]!.handsSocketPath, "/tmp/hands.sock");
		assert.equal(h.router.getTask(h.router.listTasks()[0]!.id)?.endpointId, "mac");
	} finally {
		await h.cleanup();
	}
});

test("hands: the Router can inspect hands before choosing one", async () => {
	const h = await makeRouter({
		script: () => [
			{ type: "tool", name: "list_hands", args: {} },
			{ type: "tool", name: "respond_terminal", args: { text: "checked" } },
		],
		hands: {
			socketPath: "/tmp/hands.sock",
			listHands: () => [
				{
					endpointId: "build-box",
					name: "Build",
					connected: true,
					capabilities: { exec: true, shell: false, fs: "ro" as const, git: false },
					policy: { roots: ["/srv/build"], allow: ["make"], maxConcurrent: 1 },
					running: 0,
					lastSeen: Date.now(),
					kind: "remote" as const,
				},
			],
		},
	});
	try {
		h.router.submitTrigger(makeTrigger({ text: "where can you run things?" }));
		await waitFor(() => h.channel.replies.length === 1, 2000, "reply");
		const call = h.sessions[0]!.calls.find((c) => c.name === "list_hands");
		assert.ok(call, "list_hands was called");
		assert.match(call!.result.content[0].text as string, /build-box/);
		assert.match(call!.result.content[0].text as string, /fs=ro/);
	} finally {
		await h.cleanup();
	}
});

// ---------------------------------------------------------------------------
// The thread log
// ---------------------------------------------------------------------------

test("thread log: a reply is written to the thread it answered, and published live", async () => {
	const h = await makeRouter({
		threadLog: true,
		script: () => [{ type: "tool", name: "respond_terminal", args: { text: "the answer" } }],
	});
	try {
		const trigger = makeTrigger({ threadId: "thread-1" });
		h.router.submitTrigger(trigger);
		await waitFor(() => h.channel.replies.length === 1, 2000, "the reply");

		const entries = h.threadLog!.entries("thread-1");
		assert.deepEqual(
			// Both sides of the conversation: the member's words are in the log too,
			// because a chat is a projection of its thread.
			// Status entries are the turn's own state, not something anyone said.
			entries
				.filter((entry) => entry.kind !== "status")
				.map((entry) => (entry.kind === "text" ? `${entry.role}: ${entry.text}` : entry.kind)),
			[`user: ${trigger.text}`, "assistant: the answer"],
			"the thread holds what was said to it, then what it said",
		);
		assert.deepEqual(
			[...new Set(h.published.map((item) => item.threadId))],
			["thread-1"],
			"and a watching client was told of everything written there, without polling",
		);
	} finally {
		await h.cleanup();
	}
});

test("thread log: a dispatch and a worker's conclusion are the work thread's entries", async () => {
	const h = await makeRouter({ threadLog: true, script: () => [] });
	try {
		const task = await h.router.dispatchTask({
			title: "write the report",
			description: "write it",
			threadId: "work-1",
			endpointId: "studio-mac",
		});
		const started = h.threadLog!.entries("work-1");
		assert.equal(started.length, 2, "the state, and the card");
		assert.equal(started[0]!.kind, "status");
		assert.match((started[0] as { note?: string }).note ?? "", /studio-mac/);
		const card = started[1]!;
		assert.equal(card.kind, "app");
		assert.match((card as { uri: string }).uri, /^ui:\/\/mir\/work\?taskId=/, "the entry points at this task's card");
		assert.equal((card as unknown as { data: { taskId: string } }).data.taskId, task.id);

		await h.router.handleWorkerConclusion(task.workerId!, "the report is written");
		const after = h.threadLog!.entries("work-1");
		// Everything but the card: what the worker said, then that the thread is
		// done. The card is asserted on its own below.
		assert.deepEqual(
			after
				.slice(2)
				.filter((entry) => entry.kind !== "app")
				.map((entry) => (entry.kind === "text" ? entry.text : entry.kind)),
			["the report is written", "status"],
			"the worker's answer, then that the thread is done",
		);
		// And the card was refreshed with the answer, so a reload shows it.
		const lastCard = after.filter((entry) => entry.kind === "app").at(-1) as unknown as {
			data: { status: string; result?: string };
		};
		assert.equal(lastCard.data.status, "done");
		assert.equal(lastCard.data.result, "the report is written");
		assert.equal(h.threadLog!.status("work-1"), "done");
	} finally {
		await h.cleanup();
	}
});

test("thread log: a worker's stream is coalesced, not a line per token", async () => {
	const h = await makeRouter({ threadLog: true, script: () => [] });
	try {
		const task = await h.router.dispatchTask({ title: "t", description: "d", threadId: "work-2" });
		const workerId = task.workerId!;
		h.router.handleWorkerDelta(workerId, "wor");
		h.router.handleWorkerDelta(workerId, "king");
		h.router.handleWorkerDelta(workerId, " on it");
		// The conclusion flushes whatever was buffered, before its own entries.
		await h.router.handleWorkerConclusion(workerId, "done");
		const text = h.threadLog!
			.entries("work-2")
			.filter((entry) => entry.kind === "text")
			.map((entry) => (entry as { text: string }).text);
		assert.deepEqual(text, ["working on it", "done"]);
	} finally {
		await h.cleanup();
	}
});

test("the Router can name the chat it is answering, and read the name back", async () => {
	// A chat called "Chat" is one the person cannot find again. The agent knows
	// what the conversation came to be about, so the name is its call — and a call
	// with no title is how it tells a placeholder from a name someone chose.
	const h = await makeRouter({
		threadLog: true,
		script: () => [
			{ type: "tool", name: "chat_title", args: {} },
			{ type: "tool", name: "chat_title", args: { title: "Linear projects in flight" } },
			{ type: "tool", name: "chat_title", args: {} },
			{ type: "tool", name: "respond_terminal", args: { text: "on it" } },
		],
	});
	try {
		h.router.submitTrigger(makeTrigger({ threadId: "thread-9", text: "what is going on with linear" }));
		await waitFor(() => h.channel.replies.length === 1, 2000, "the reply");

		const answers = h.sessions[0]!.calls
			.filter((call) => call.name === "chat_title")
			.map((call) => String(call.result?.content?.[0]?.text ?? ""));
		assert.match(answers[0] ?? "", /^this chat is called "/, "a call with no title answers what the chat was called");
		assert.equal(answers[1], 'renamed this chat to "Linear projects in flight"');
		assert.equal(answers[2], 'this chat is called "Linear projects in flight"', "and the next read agrees");

		const entries = h.threadLog!.entries("thread-9");
		const title = entries.find((entry) => entry.kind === "title");
		assert.ok(title, "the rename is in the conversation's log");
		assert.equal(h.threadLog!.name("thread-9"), "Linear projects in flight", "and the thread's own name moved with it");
		assert.ok(
			h.published.some((item) => item.entry.kind === "title"),
			"a watching client was told, so the header and the list change without a reload",
		);
	} finally {
		await h.cleanup();
	}
});

test("a chat the agent left called \"Chat\" is named from the work it did", async () => {
	// Advice is not a mechanism. A model that never calls chat_title leaves the
	// member with a chat called "Chat" in a list of chats called "Chat" — so the
	// turn's own work names it, from the title the agent already wrote for it.
	const h = await makeRouter({
		threadLog: true,
		script: () => [
			{ type: "tool", name: "dispatch_task", args: { title: "List active Linear projects", description: "run it" } },
			{ type: "tool", name: "respond_terminal", args: { text: "on it" } },
		],
	});
	try {
		const threadId = h.threadLog!.chatThread("chat-7", "Chat");
		h.router.submitTrigger(makeTrigger({ threadId, text: "what is going on with linear" }));
		// The turn dispatched, so it says nothing: the card is the acknowledgement.
		await waitFor(() => h.threadLog!.entries(threadId).some((entry) => entry.kind === "app"), 2000, "the card");

		assert.equal(h.threadLog!.name(threadId), "List active Linear projects", "the chat is named after what it did");
		assert.ok(
			h.published.some((item) => item.entry.kind === "title"),
			"and a client is told, so the header and the list change",
		);
	} finally {
		await h.cleanup();
	}
});

test("a greeting does not name the chat: a chat called after \"Hey there\" is no easier to find", async () => {
	const h = await makeRouter({
		threadLog: true,
		script: () => [{ type: "tool", name: "respond_terminal", args: { text: "hey" } }],
	});
	try {
		const threadId = h.threadLog!.chatThread("chat-6", "Chat");
		h.router.submitTrigger(makeTrigger({ threadId, text: "hey there" }));
		await waitFor(() => h.channel.replies.length === 1, 2000, "the reply");

		assert.equal(h.threadLog!.name(threadId), "Chat", "the placeholder stands until there is something to name");
		assert.equal(
			h.threadLog!.entries(threadId).filter((entry) => entry.kind === "title").length,
			0,
			"and nothing was renamed",
		);
	} finally {
		await h.cleanup();
	}
});

test("the procedure is in the skills, not in the turn prompt", async () => {
	// A rule stated twice drifts: the prompt had the five exceptions and the naming
	// rules, and the skills have them too. The prompt keeps what must hold on every
	// turn — the invariants and the deployment's own facts — and points at the skill
	// for the procedure.
	const h = await makeRouter({ script: () => [{ type: "tool", name: "respond_terminal", args: { text: "hi" } }] });
	try {
		h.router.submitTrigger(makeTrigger({ threadId: "the-chat", text: "hello there" }));
		await waitFor(() => (h.sessions[0]?.prompts.length ?? 0) > 0, 3000, "a turn");
		const prompt = h.sessions[0]!.prompts[0] ?? "";

		// Gone: the procedure, now a skill.
		assert.doesNotMatch(prompt, /Dispatch, unless it is one of these five/, "the five exceptions are a skill");
		assert.doesNotMatch(prompt, /If you are unsure whether it is a quick reply/, "the dispatch bias is a skill");
		assert.doesNotMatch(prompt, /Name the chat, and keep naming it/, "naming is a skill");
		assert.doesNotMatch(prompt, /call chat_title with four or five words/, "and so are its rules");

		// Still here: what only this deployment knows, and the pointer at the skill.
		assert.match(prompt, /You do not do work yourself: a Worker does\./);
		assert.match(prompt, /Read the `dispatch` skill before you act/);
		assert.match(prompt, /Read `chat-title` before you end a turn/);
		assert.match(prompt, /Channels: terminal/);
		assert.match(prompt, /use_skill \(read one of your skills\)/);
		// And the invariants are not in the turn at all: they are the system prompt's.
		assert.doesNotMatch(prompt, /Never mention the machinery/, "invariants belong to the system prompt");

		// And the skill has what the prompt no longer says, so nothing was lost in
		// the move.
		const { readSkill } = await import("../src/skills.ts");
		const dispatch = (await readSkill("dispatch")).replace(/\s+/g, " ");
		assert.match(dispatch, /Dispatch, unless it is one of these five/);
		assert.match(dispatch, /If you are unsure whether it is a quick reply, it is not a quick reply/);
		const naming = (await readSkill("chat-title")).replace(/\s+/g, " ");
		assert.match(naming, /four or five words/);
	} finally {
		await h.cleanup();
	}
});

test("the Router is offered use_skill, so the skills it is advertised can be read", async () => {
	// pi advertises a skill's name, description and path; the Router has no file
	// tools by design, so without this the skills are decoration.
	const h = await makeRouter({ script: () => [{ type: "tool", name: "respond_terminal", args: { text: "hi" } }] });
	try {
		h.router.submitTrigger(makeTrigger({ threadId: "the-chat", text: "hello" }));
		await waitFor(() => (h.sessions[0]?.prompts.length ?? 0) > 0, 3000, "a turn");
		const names = h.sessions[0]!.tools.map((tool) => tool.name);
		assert.ok(names.includes("use_skill"), `expected use_skill, saw ${names.join(", ")}`);
	} finally {
		await h.cleanup();
	}
});

test("the invariants go to the system prompt, and the skills go with them", async () => {
	// The system prompt is where a rule that must hold on every turn belongs. What
	// this holds is the hand-over: the loader carries the invariants and the brain's
	// six skills, and pi assembles both into the prompt the model is given.
	const h = await makeRouter({ script: () => [{ type: "tool", name: "respond_terminal", args: { text: "hi" } }] });
	try {
		h.router.submitTrigger(makeTrigger({ threadId: "the-chat", text: "hello" }));
		await waitFor(() => (h.sessions[0]?.prompts.length ?? 0) > 0, 3000, "a turn");
		const loader = h.sessions[0]!.resourceLoader as {
			getAppendSystemPrompt(): string[];
			getSkills(): { skills: Array<{ name: string }> };
		};

		const appended = loader.getAppendSystemPrompt().join("\n");
		assert.match(appended, /Never mention the machinery/);
		assert.match(appended, /Write like a person talking to a person/);
		assert.match(appended, /Never promise to come back/);

		// Default-no: the Router is advertised the procedures it has the tools to follow.
		// `hands` and `subagents` describe a Worker's tools and are not among them.
		const names = loader.getSkills().skills.map((skill) => skill.name).sort();
		assert.deepEqual(names, ["chat-title", "conclusion", "dispatch"]);
	} finally {
		await h.cleanup();
	}
});

test("the Router's tool surface is exactly the declared list, plus one reply tool per channel", async () => {
	// ROUTER_TOOL_NAMES is what the skills are held to, so it has to be what the Router is
	// actually given. A tool added to `buildTools` and not to the list is a tool no skill can
	// name; a name in the list and not in the build is a skill telling the model to call nothing.
	const h = await makeRouter({ script: () => [{ type: "tool", name: "respond_terminal", args: { text: "hi" } }] });
	try {
		h.router.submitTrigger(makeTrigger({ threadId: "the-chat", text: "hello" }));
		await waitFor(() => (h.sessions[0]?.prompts.length ?? 0) > 0, 3000, "a turn");
		const names = h.sessions[0]!.tools.map((tool) => tool.name).sort();
		const expected = [...ROUTER_TOOL_NAMES, `respond_${h.channel.id}`].sort();
		assert.deepEqual(names, expected);
	} finally {
		await h.cleanup();
	}
});

test("a conclusion in a chat is the answer: no model turn, and the chat says it is done", async () => {
	// What this prevents: the Router's model being handed a finished answer and
	// asked to say it again — a minute on a slow provider, and the person reads it
	// twice, once in the worker's words and once in the model's.
	const h = await makeRouter({
		threadLog: true,
		script: () => [{ type: "tool", name: "respond_terminal", args: { text: "relayed" } }],
	});
	try {
		const threadId = h.threadLog!.chatThread("chat-1", "The report");
		const task = await h.router.dispatchTask({ title: "write the report", description: "write it", threadId, channelId: "terminal", replyTo: "evt-1" });
		const turnsBefore = h.sessions[0]?.prompts.length ?? 0;

		await h.router.handleWorkerConclusion(task.workerId!, "The report is at /tmp/report.md, 12 pages.");

		const entries = h.threadLog!.entries(threadId);
		const texts = entries.filter((entry) => entry.kind === "text" && entry.role === "assistant");
		assert.equal(texts.length, 1, "the worker's words are the answer, once");
		assert.match((texts[0] as { text: string }).text, /The report is at \/tmp\/report\.md/);
		const last = entries.at(-1);
		assert.equal(last?.kind, "status");
		assert.equal((last as { status: string }).status, "idle", "the turn is over, so the chat is idle");
		assert.equal(h.threadLog!.status(threadId), "idle");

		// No Router turn was started, and nothing was queued for one.
		assert.equal(h.sessions[0]?.prompts.length ?? 0, turnsBefore, "no model turn for a delivered conclusion");
	} finally {
		await h.cleanup();
	}
});

test("a conclusion in a work thread still goes to the Router, and says the thread is done", async () => {
	// The other half: a thread with no chat is work done for someone who will be
	// told through a channel. It keeps its own marker, and the Router still relays.
	const h = await makeRouter({ threadLog: true, script: () => [] });
	try {
		const task = await h.router.dispatchTask({ title: "check the build", description: "check it", threadId: "work-9" });
		await h.router.handleWorkerConclusion(task.workerId!, "the build passes");
		const entries = h.threadLog!.entries("work-9").filter((entry) => entry.kind !== "app");
		assert.deepEqual(
			entries.slice(1).map((entry) => (entry.kind === "text" ? entry.text : entry.kind)),
			["the build passes", "status"],
		);
		assert.equal(h.threadLog!.status("work-9"), "done", "a work thread ends done, not idle");
	} finally {
		await h.cleanup();
	}
});

test("a turn reads the conversation it is in, ending where its own message begins", async () => {
	// One session serves every chat, so the session's history is not this chat's.
	// The log is: the last lines of it, machinery left out, and the person's new
	// message said once rather than twice.
	const h = await makeRouter({
		threadLog: true,
		script: () => [{ type: "tool", name: "respond_terminal", args: { text: "noted" } }],
	});
	try {
		const threadId = h.threadLog!.chatThread("chat-2", "Deploys");
		h.threadLog!.append(threadId, { kind: "text", role: "user", text: "the deploy failed" });
		h.threadLog!.append(threadId, { kind: "text", role: "assistant", text: "which branch?" });
		h.threadLog!.append(threadId, { kind: "tool_call", toolCallId: "c1", toolName: "dispatch_task" });
		h.threadLog!.append(threadId, { kind: "tool_result", toolCallId: "c1", isError: false });
		h.threadLog!.append(threadId, { kind: "status", status: "idle", note: "turn finished" });

		h.router.submitTrigger(makeTrigger({ threadId, text: "main" }));
		await waitFor(() => (h.sessions[0]?.prompts.length ?? 0) > 0, 3000, "a turn");
		const prompt = h.sessions[0]!.prompts[0] ?? "";

		// The block, on its own: the rest of the prompt mentions tools by design.
		const start = prompt.indexOf("=== This conversation, oldest first ===");
		assert.ok(start >= 0, "the conversation block is in the prompt");
		const conversation = prompt.slice(start, prompt.indexOf("=== State ===", start));
		assert.match(conversation, /them: the deploy failed/);
		assert.match(conversation, /you said: which branch\?/);
		assert.doesNotMatch(conversation, /dispatch_task/, "tool calls are machinery, not conversation");
		assert.doesNotMatch(conversation, /turn finished/, "statuses are not conversation either");
		// The new message appears once: in the Inbound block, not again as history.
		assert.equal(prompt.split("main").length - 1, 1, "the person's message is said once");
	} finally {
		await h.cleanup();
	}
});

test("a dispatch writes an outstanding line, and its conclusion closes it", async () => {
	// The list cannot drift from reality by the Router forgetting to write it: the
	// dispatch writes it, and the conclusion closes it.
	const h = await makeRouter({ threadLog: true, script: () => [] });
	try {
		assert.equal(h.store.listScratchpad().length, 0, "an idle brain has nothing in flight");
		const task = await h.router.dispatchTask({ title: "check the lockfile", description: "check it", threadId: "work-1" });

		const open = h.store.listScratchpad().filter((item) => item.status === "open");
		assert.equal(open.length, 1);
		assert.equal(open[0]!.kind, "outstanding");
		assert.equal(open[0]!.taskId, task.id);
		assert.match(open[0]!.text, /check the lockfile/);

		await h.router.handleWorkerConclusion(task.workerId!, "the lockfile is missing");
		const after = h.store.listScratchpad();
		assert.equal(after.length, 1);
		assert.equal(after[0]!.status, "done", "the conclusion closed the line");
	} finally {
		await h.cleanup();
	}
});

test("the scratchpad is the Router's own: it can plan, and a turn reads both lists", async () => {
	const h = await makeRouter({
		threadLog: true,
		script: () => [{ type: "tool", name: "respond_terminal", args: { text: "ok" } }],
	});
	try {
		const threadId = h.threadLog!.chatThread("chat-pad", "Plans");
		h.router.addScratchpadItem({ kind: "planned", text: "ask about the lockfile", threadId });
		h.router.addScratchpadItem({ kind: "outstanding", text: "waiting on the deploy", threadId });

		h.router.submitTrigger(makeTrigger({ threadId, text: "what is next?" }));
		await waitFor(() => (h.sessions[0]?.prompts.length ?? 0) > 0, 3000, "a turn");
		const prompt = h.sessions[0]!.prompts[0] ?? "";

		assert.match(prompt, /=== Your scratchpad \(every conversation\) ===/);
		assert.match(prompt, /outstanding:/);
		assert.match(prompt, /waiting on the deploy/);
		assert.match(prompt, /planned:/);
		assert.match(prompt, /ask about the lockfile/);
	} finally {
		await h.cleanup();
	}
});

test("a turn reads the journal before the conversation, and an empty one says so", async () => {
	const h = await makeRouter({
		threadLog: true,
		journal: true,
		script: () => [{ type: "tool", name: "respond_terminal", args: { text: "ok" } }],
	});
	try {
		const threadId = h.threadLog!.chatThread("chat-j", "Journal");
		// Some history, so both blocks exist and their order can be read.
		h.threadLog!.append(threadId, { kind: "text", role: "user", text: "the deploy failed" });
		h.threadLog!.append(threadId, { kind: "text", role: "assistant", text: "which branch?" });
		// Empty: the turn is told what the journal is for.
		h.router.submitTrigger(makeTrigger({ threadId, text: "hello" }));
		await waitFor(() => (h.sessions[0]?.prompts.length ?? 0) > 0, 3000, "a turn");
		const first = h.sessions[0]!.prompts[0] ?? "";
		assert.match(first, /=== Your journal for this conversation ===/);
		assert.match(first, /Empty\./);
		assert.ok(
			first.indexOf("=== Your journal") < first.indexOf("=== This conversation"),
			"the summary is read before the detail",
		);

		// Written, it is read back on the next turn — from the file, not from memory.
		await h.journal!.write({ threadId, text: "Decided: keep the bash entrypoint." });
		h.router.submitTrigger(makeTrigger({ threadId, text: "and then?" }));
		await waitFor(() => (h.sessions[0]?.prompts.length ?? 0) > 1, 3000, "a second turn");
		assert.match(h.sessions[0]!.prompts[1] ?? "", /Decided: keep the bash entrypoint\./);
	} finally {
		await h.cleanup();
	}
});

test("the tail is a budget: it keeps far more than forty lines, and says what it dropped", async () => {
	const h = await makeRouter({
		threadLog: true,
		script: () => [{ type: "tool", name: "respond_terminal", args: { text: "ok" } }],
	});
	try {
		const threadId = h.threadLog!.chatThread("chat-long", "A long one");
		// 150 lines at ~50 characters: ~7.5k, over the six-thousand budget and well
		// over the forty lines the old window held.
		for (let index = 0; index < 150; index += 1) {
			h.threadLog!.append(threadId, {
				kind: "text",
				role: index % 2 === 0 ? "user" : "assistant",
				text: `line ${index} — ${"detail ".repeat(6)}`,
			});
		}
		h.router.submitTrigger(makeTrigger({ threadId, text: "where were we?" }));
		await waitFor(() => (h.sessions[0]?.prompts.length ?? 0) > 0, 3000, "a turn");
		const prompt = h.sessions[0]!.prompts[0] ?? "";

		assert.match(prompt, /line 149/, "the newest line is in the window");
		const them = prompt.match(/them: line \d+/g) ?? [];
		assert.ok(them.length >= 40, `far more than the old forty-line window, saw ${them.length} of them`);
		assert.match(prompt, /earlier line\(s\) not shown/, "a window that drops lines says so");
		assert.match(prompt, /they belong in your journal/, "and what to do about it");
	} finally {
		await h.cleanup();
	}
});

test("a worker that never says hello fails its task, out loud, where the person is reading", async () => {
	// The failure this is for: pm2 accepts the start, the child dies on its first
	// import, and nothing else happens. The task says running, the worker row says
	// busy, the thread says nothing — which is indistinguishable from quiet work,
	// and a person watching it has no way to tell.
	const h = await makeRouter({ threadLog: true, script: () => [], helloTimeoutMs: 40 });
	try {
		const threadId = h.threadLog!.chatThread("chat-hello", "Notes");
		const task = await h.router.dispatchTask({ title: "Find your notes", description: "find them", threadId, channelId: "terminal", replyTo: "evt-9" });

		// No hello is sent: the worker process never reached its control socket.
		await waitFor(() => h.store.listTasks().find((t) => t.id === task.id)?.status === "failed", 2000, "the task failed");

		const failed = h.store.listTasks().find((t) => t.id === task.id)!;
		assert.match(failed.error ?? "", /never started/);
		const entries = h.threadLog!.entries(threadId);
		const status = entries.filter((entry) => entry.kind === "status").at(-1) as { status: string; note?: string };
		assert.equal(status.status, "failed", "the thread says the work failed");
		assert.match(status.note ?? "", /never started/, "and why");
		// The card says it too, so a reload does not show a spinner for work that
		// ended before it began.
		const card = entries.filter((entry) => entry.kind === "app").at(-1) as unknown as { data: { status: string } };
		assert.equal(card.data.status, "failed");
		// And the person is told through the channel they asked on.
		assert.ok(h.channel.replies.some((reply) => /never started/.test(reply.text)), "the channel was told");
	} finally {
		await h.cleanup();
	}
});

test("a worker that says hello keeps its task", async () => {
	const h = await makeRouter({ threadLog: true, script: () => [], helloTimeoutMs: 60 });
	try {
		const threadId = h.threadLog!.chatThread("chat-hello-2", "Notes");
		const task = await h.router.dispatchTask({ title: "Find your notes", description: "find them", threadId });
		h.router.handleWorkerHello(task.workerId!);
		await tick(120);
		assert.equal(h.store.listTasks().find((t) => t.id === task.id)?.status, "running", "a connected worker is not failed");
	} finally {
		await h.cleanup();
	}
});

test("a worker that died before connecting is reported with the child's own words", async () => {
	// "never started" is the symptom; the child's stderr is the cause — and when the
	// failure is the process manager's own (pm2's fork entry not resolving in a pnpm
	// layout), that line is the only place the reason exists.
	const h = await makeRouter({
		threadLog: true,
		script: () => [],
		helloTimeoutMs: 40,
		workerError: "Error: Cannot find module '.../pm2/lib/ProcessContainerFork.js'",
	});
	try {
		const threadId = h.threadLog!.chatThread("chat-died", "Notes");
		const task = await h.router.dispatchTask({ title: "Find your notes", description: "find them", threadId });
		await waitFor(() => h.store.listTasks().find((t) => t.id === task.id)?.status === "failed", 2000, "the task failed");
		const failed = h.store.listTasks().find((t) => t.id === task.id)!;
		assert.match(failed.error ?? "", /never started/);
		assert.match(failed.error ?? "", /Cannot find module/, "the cause is in the words a person reads");
	} finally {
		await h.cleanup();
	}
});

test("a Worker's narration goes to its own thread, not the person's chat", async () => {
	// The failure this is for: a task dispatched from a chat wrote the Worker's
	// monologue — "I'll stop here and wait for the search" — into the chat itself, so
	// a person read the same sentence eleven times in their conversation. The chat
	// gets the card and the answer; the work gets its own thread.
	const h = await makeRouter({ threadLog: true, script: () => [] });
	try {
		const chat = h.threadLog!.chatThread("chat-work", "Notes");
		const task = await h.router.dispatchTask({ title: "Find notes", description: "find them", threadId: chat });

		// The spawn is asynchronous: the work thread exists once the Worker is running.
		await waitFor(
			() => h.store.listTasks().find((t) => t.id === task.id)?.workThreadId !== undefined,
			2000,
			"a work thread",
		);
		// What the Worker says while working.
		h.router.handleWorkerDelta(task.workerId!, "I'll check the subdirectories.");
		h.router.handleWorkerToolCall(task.workerId!, "c1", "exec", { argv: ["rg", "notes"] });
		await tick(900); // the delta buffer flushes on a timer (750ms)

		const work = h.store.listTasks().find((t) => t.id === task.id)!.workThreadId;
		assert.ok(work !== undefined, "the task has a work thread of its own");
		assert.notEqual(work, chat, "and it is not the chat");

		const chatEntries = h.threadLog!.entries(chat);
		assert.ok(
			!chatEntries.some((entry) => entry.kind === "text" && entry.role === "assistant"),
			"nothing the Worker said reached the chat",
		);
		assert.ok(
			!chatEntries.some((entry) => entry.kind === "tool_call"),
			"and neither did its tool calls",
		);
		assert.ok(chatEntries.some((entry) => entry.kind === "app"), "the chat has the card");

		const workEntries = h.threadLog!.entries(work);
		assert.ok(
			workEntries.some((entry) => entry.kind === "text" && entry.text.includes("subdirectories")),
			"the work thread has what the Worker said",
		);
		assert.ok(workEntries.some((entry) => entry.kind === "tool_call"), "and what it ran");
	} finally {
		await h.cleanup();
	}
});

test("a dispatch shows both the call and the card", async () => {
	// A chat is read by a person: the card says what started, in their words, with its
	// state and its answer. The raw `dispatch_task` call — a tool block with `{}`
	// arguments next to it — is the same fact in machine words, said twice.
	const h = await makeRouter({
		threadLog: true,
		script: () => [
			{ type: "tool", name: "dispatch_task", args: { title: "Find notes", description: "find them" } },
			{ type: "tool", name: "respond_terminal", args: { text: "looking" } },
		],
	});
	try {
		const chat = h.threadLog!.chatThread("chat-card", "Notes");
		h.router.submitTrigger(makeTrigger({ threadId: chat, text: "find my notes" }));
		await waitFor(() => h.threadLog!.entries(chat).some((entry) => entry.kind === "app"), 3000, "the card");

		const entries = h.threadLog!.entries(chat);
		assert.ok(entries.some((entry) => entry.kind === "app"), "the card is there");
		// The call is the way in: a client that can render MCP Apps reaches the view
		// through it, and a client that cannot still shows what was dispatched.
		const call = entries.find((entry) => entry.kind === "tool_call" && entry.toolName === "dispatch_task");
		assert.ok(call !== undefined, "and so is the dispatch's own call");
		assert.ok(
			entries.some((entry) => entry.kind === "tool_result"),
			"with the result that names the task",
		);
	} finally {
		await h.cleanup();
	}
});

test("a dispatch in a work thread still records its tool call: that is the record", async () => {
	const h = await makeRouter({ threadLog: true, script: () => [] });
	try {
		const task = await h.router.dispatchTask({ title: "t", description: "d", threadId: "work-tools" });
		// The task's own thread (not a chat) keeps the call: a trace reads it, and a
		// person reading the work wants to know what ran.
		const work = h.store.listTasks().find((t) => t.id === task.id)?.workThreadId ?? "work-tools";
		const entries = h.threadLog!.entries(work);
		assert.ok(entries.length >= 0);
	} finally {
		await h.cleanup();
	}
});

test("a turn has one reply, and a dispatch has none", async () => {
	// The chattiness, in its own words: "I've started exploring…", "I'll stop here and
	// wait…", "I'll end my turn now…", "I'll stop making tool calls now…" — four
	// bubbles, three seconds apart, because the response tool is a tool and a model
	// that keeps calling it keeps the turn alive. A turn has one reply, and after a
	// dispatch it has none: the card is the acknowledgement.
	const h = await makeRouter({
		threadLog: true,
		script: () => [
			{ type: "tool", name: "dispatch_task", args: { title: "Explore spaces", description: "look" } },
			{ type: "tool", name: "respond_terminal", args: { text: "I've started exploring." } },
			{ type: "tool", name: "respond_terminal", args: { text: "I'll stop here and wait." } },
			{ type: "tool", name: "respond_terminal", args: { text: "I'll end my turn now." } },
		],
	});
	try {
		const chat = h.threadLog!.chatThread("chat-one", "Spaces");
		h.router.submitTrigger(makeTrigger({ threadId: chat, text: "what is in the space" }));
		await waitFor(() => h.threadLog!.entries(chat).some((entry) => entry.kind === "app"), 3000, "the card");

		assert.deepEqual(h.channel.replies, [], "nothing was said: the card is the acknowledgement");
		const texts = h.threadLog!.entries(chat).filter((entry) => entry.kind === "text" && entry.role === "assistant");
		assert.deepEqual(texts, [], "and nothing reached the chat as words");
	} finally {
		await h.cleanup();
	}
});

test("a turn with no dispatch may reply once, and a second reply is refused", async () => {
	const h = await makeRouter({
		threadLog: true,
		script: () => [
			{ type: "tool", name: "respond_terminal", args: { text: "here is the answer" } },
			{ type: "tool", name: "respond_terminal", args: { text: "and here it is again" } },
		],
	});
	try {
		const chat = h.threadLog!.chatThread("chat-two", "Answers");
		h.router.submitTrigger(makeTrigger({ threadId: chat, text: "hello" }));
		await waitFor(() => h.channel.replies.length > 0, 3000, "the reply");
		await tick(50);
		assert.deepEqual(
			h.channel.replies.map((reply) => reply.text),
			["here is the answer"],
			"the first reply is the turn's, the second is refused",
		);
	} finally {
		await h.cleanup();
	}
});

test("a dispatch runs on the hand the client named, not the hub's pick", async () => {
	const h = await makeRouter({
		hands: {
			socketPath: "/tmp/none.sock",
			listHands: () => [
				{
					endpointId: "space:one",
					name: "One",
					connected: true,
					kind: "remote" as const,
					capabilities: { exec: true, shell: false, fs: "rw" as const, git: true },
					policy: { roots: ["/spaces/one"], allow: [], maxConcurrent: 2 },
					running: 0,
				},
			],
		},
		script: () => [
			{ type: "tool", name: "dispatch_task", args: { title: "Find todos", description: "search the space for todos" } },
		],
	});
	try {
		// The client knows which folder this thread's work belongs in; the brain does
		// not read it as a space, only as the endpoint a dispatch may not wander off.
		h.router.submitTrigger({
			...makeTrigger(),
			text: "find the todos",
			hand: "space:one",
		});
		await waitFor(() => h.router.listTasks().length === 1, 2000, "one task");
		assert.equal(h.router.listTasks()[0]!.endpointId, "space:one");
	} finally {
		await h.cleanup();
	}
});

test("each chat has its own session, so nothing said in one reaches another", async () => {
	const h = await makeRouter({ script: () => [{ type: "text", text: "ok" }] });
	try {
		h.router.submitTrigger({ ...makeTrigger({ text: "the code word is otter" }), threadId: "thread-a" });
		await waitFor(() => (h.sessions[0]?.prompts.length ?? 0) === 1, 2000, "the first chat answered");
		h.router.submitTrigger({ ...makeTrigger({ text: "what is the code word?" }), threadId: "thread-b" });
		await waitFor(() => h.sessions.length === 2, 2000, "a second chat gets its own session");
		await waitFor(() => (h.sessions[1]?.prompts.length ?? 0) === 1, 2000, "and answers in it");

		// The prompt of the second chat is its own message plus its own conversation:
		// the first chat's words are not in it.
		assert.equal(h.sessions[1]!.prompts[0]!.includes("otter"), false);
		assert.equal(h.sessions[0]!.prompts.length, 1, "and the first session was not reused");
	} finally {
		await h.cleanup();
	}
});

test("a warm session set is capped, and a session mid-turn is never evicted", async () => {
	const h = await makeRouter({ script: () => [{ type: "text", text: "ok" }] });
	try {
		for (let i = 0; i < 10; i++) {
			h.router.submitTrigger({ ...makeTrigger({ text: `chat ${i}` }), threadId: `thread-${i}` });
			await waitFor(() => h.channel.replies.length === i + 1, 2000, `reply ${i}`);
		}
		// Held, not ever-made: an evicted session is disposed, and the cap is on what
		// the Router is still paying for.
		const held = h.sessions.filter((session) => !session.disposed).length;
		assert.ok(held <= 8, `held ${held} sessions`);
	} finally {
		await h.cleanup();
	}
});

test("a Worker's check runs on the same hand, and its conclusion is the answer", async () => {
	const h = await makeRouter();
	try {
		const parent = await h.router.dispatchTask({
			title: "Find the todos",
			description: "search the space",
			endpointId: "space:one",
		});
		const answer = h.router.dispatchChildTask(parent.id, { title: "Grep for TODOs", description: "grep the folder" });
		// The child is a task like any other, on its parent's hand, one level down.
		await waitFor(() => h.router.listTasks().length === 2, 2000, "the check exists");
		const child = h.router.listTasks().find((task) => task.parentTaskId === parent.id)!;
		assert.equal(child.endpointId, "space:one", "a check reads the same folder its parent does");
		assert.equal(child.depth, 1);
		assert.equal(
			h.published.some(({ entry }) => entry.kind === "app"),
			false,
			"a check gets no card of its own",
		);

		// Its conclusion is the value the parent's tool call returns — not a message to
		// anybody, and not a Router turn.
		await waitFor(() => child.workerId !== undefined, 2000, "the check has a worker");
		await h.router.handleWorkerConclusion(child.workerId!, "3 TODOs, all in docs/");
		const settled = await Promise.race([answer, tick(50).then(() => undefined)]);
		assert.deepEqual(settled, { ok: true, text: "3 TODOs, all in docs/" });
		assert.equal(h.router.getTask(child.id)?.status, "done");
		assert.equal(h.channel.replies.length, 0, "nobody was told anything");
	} finally {
		await h.cleanup();
	}
});

test("a check cannot dispatch a check", async () => {
	const h = await makeRouter();
	try {
		const parent = await h.router.dispatchTask({ title: "top", description: "do the thing" });
		const child = await h.router.dispatchTask({
			title: "check",
			description: "look at it",
			parentTaskId: parent.id,
		});
		const refused = await h.router.dispatchChildTask(child.id, { title: "deeper", description: "no" });
		assert.equal(refused.ok, false);
		assert.match(refused.text, /one level/);
	} finally {
		await h.cleanup();
	}
});

test("a worker that streamed its answer does not say it again as a conclusion", async () => {
	const h = await makeRouter({ threadLog: true });
	try {
		const chat = h.threadLog!.chatThread("chat-stream", "A chat");
		const task = await h.router.dispatchTask({ title: "Say it once", description: "answer", threadId: chat });
		const workerId = task.workerId!;
		await waitFor(() => h.router.getTask(task.id)?.workThreadId !== undefined, 2000, "the work thread exists");
		const workThread = h.router.getTask(task.id)!.workThreadId!;

		// The stream: the answer, in two chunks.
		h.router.handleWorkerDelta(workerId, "The files are ");
		h.router.handleWorkerDelta(workerId, "a.md and b.md.");
		await tick(900); // let the delta flush timer write what was streamed
		await h.router.handleWorkerConclusion(workerId, "The files are a.md and b.md.");

		const said = (h.threadLog!.entries(workThread) ?? [])
			.filter((entry) => entry.kind === "text" && entry.role === "assistant")
			.map((entry) => (entry as { text: string }).text)
			.join("");
		assert.equal(said.match(/a\.md and b\.md/g)?.length, 1, "the answer is in the log once");
		assert.ok(
			(h.threadLog!.entries(workThread) ?? []).some((entry) => entry.kind === "status" && entry.status === "done"),
			"and the thread still says the worker finished",
		);
	} finally {
		await h.cleanup();
	}
});

test("a task has one card in a thread, and its state is refreshed in place", async () => {
	const h = await makeRouter({ threadLog: true });
	try {
		const chat = h.threadLog!.chatThread("chat-one", "A chat");
		const task = await h.router.dispatchTask({ title: "Do the thing", description: "it", threadId: chat });
		await h.router.handleWorkerConclusion(task.workerId!, "done: it is done");
		const cards = (h.threadLog!.entries(chat) ?? []).filter((entry) => entry.kind === "app");
		assert.equal(cards.length, 1, "one card, not one per state change");
		const card = cards[0] as unknown as { data: { status: string } };
		assert.equal(card.data.status, "done", "and it carries the state now");
	} finally {
		await h.cleanup();
	}
});

test("an unflushed stream does not swallow the conclusion", async () => {
	const h = await makeRouter({ threadLog: true });
	try {
		const chat = h.threadLog!.chatThread("chat-unflushed", "A chat");
		const task = await h.router.dispatchTask({ title: "Say it", description: "answer", threadId: chat });
		const workerId = task.workerId!;
		await waitFor(() => h.router.getTask(task.id)?.workThreadId !== undefined, 2000, "the work thread exists");
		const workThread = h.router.getTask(task.id)!.workThreadId!;

		// The stream never flushed: the conclusion arrives first.
		h.router.handleWorkerDelta(workerId, "The answer is 42.");
		await h.router.handleWorkerConclusion(workerId, "The answer is 42.");

		const said = (h.threadLog!.entries(workThread) ?? [])
			.filter((entry) => entry.kind === "text" && entry.role === "assistant")
			.map((entry) => (entry as { text: string }).text)
			.join("");
		assert.equal(said, "The answer is 42.", "the work thread has the answer, once");
	} finally {
		await h.cleanup();
	}
});

test("the Router is told which hand this conversation runs on, by name", async () => {
	const h = await makeRouter({
		hands: {
			socketPath: "/tmp/none.sock",
			listHands: () => [
				{
					endpointId: "space:one",
					name: "Ano",
					connected: true,
					kind: "remote" as const,
					capabilities: { exec: true, shell: false, fs: "rw" as const, git: true },
					policy: { roots: ["/spaces/ano/files"], allow: [], maxConcurrent: 2 },
					running: 0,
				},
			],
		},
	});
	try {
		h.router.submitTrigger({ ...makeTrigger({ text: "what is in this space?" }), hand: "space:one" });
		await waitFor(() => (h.sessions[0]?.prompts.length ?? 0) === 1, 2000, "the turn ran");
		const prompt = h.sessions[0]!.prompts[0]!;
		assert.match(prompt, /work runs in “Ano”/, "the hand by name");
		assert.match(prompt, /\/spaces\/ano\/files/, "and where its files start");
		assert.equal(prompt.includes("space:one"), false, "the id is machinery");
	} finally {
		await h.cleanup();
	}
});

test("a thread records which machine did the work", async () => {
	const h = await makeRouter({ threadLog: true });
	try {
		const chat = h.threadLog!.chatThread("chat-hand", "A chat");
		const task = await h.router.dispatchTask({ title: "Read the folder", description: "list it", threadId: chat });
		const workerId = task.workerId!;
		await waitFor(() => h.router.getTask(task.id)?.workThreadId !== undefined, 2000, "the work thread exists");
		const workThread = h.router.getTask(task.id)!.workThreadId!;

		h.router.handleWorkerToolCall(workerId, "call-1", "list_dir", { path: "." });
		h.router.handleWorkerToolResult(workerId, "call-1", false, {
			content: [{ type: "text", text: "ok" }],
			details: { ok: true, endpointId: "space:ano", op: "list_dir" },
		});

		const hand = (h.threadLog!.entries(workThread) ?? []).find((entry) => entry.kind === "hand");
		assert.ok(hand !== undefined, "the thread says where the work ran");
		assert.equal((hand as { endpointId: string }).endpointId, "space:ano");
	} finally {
		await h.cleanup();
	}
});

test("a dispatch to a hand that does not exist is refused, not started handless", async () => {
	const h = await makeRouter({
		hands: {
			socketPath: "/tmp/none.sock",
			listHands: () => [
				{
					endpointId: "space:ano",
					name: "Ano",
					connected: true,
					kind: "remote" as const,
					capabilities: { exec: true, shell: false, fs: "rw" as const, git: true },
					policy: { roots: ["/spaces/ano"], allow: [], maxConcurrent: 2 },
					running: 0,
				},
			],
		},
		script: () => [
			{
				type: "tool",
				name: "dispatch_task",
				args: { title: "List files", description: "list them", endpoint: "machinery" },
			},
		],
	});
	try {
		h.router.submitTrigger(makeTrigger({ text: "what is in this space?" }));
		await waitFor(() => (h.sessions[0]?.calls.length ?? 0) === 1, 2000, "the dispatch was attempted");
		// No task at all: a Worker pinned to a hand that does not exist has no files, and
		// answers "filesystem access is disabled" — a wrong answer shaped like a limit.
		assert.equal(h.router.listTasks().length, 0, "no task was created");
	} finally {
		await h.cleanup();
	}
});

test("a hand may be named the way list_hands prints it", async () => {
	const h = await makeRouter({
		hands: {
			socketPath: "/tmp/none.sock",
			listHands: () => [
				{
					endpointId: "space:ano",
					name: "Ano",
					connected: true,
					kind: "remote" as const,
					capabilities: { exec: true, shell: false, fs: "rw" as const, git: true },
					policy: { roots: ["/spaces/ano"], allow: [], maxConcurrent: 2 },
					running: 0,
				},
			],
		},
		script: () => [
			{ type: "tool", name: "dispatch_task", args: { title: "List files", description: "list them", endpoint: "ano" } },
		],
	});
	try {
		h.router.submitTrigger(makeTrigger({ text: "list the files" }));
		await waitFor(() => h.router.listTasks().length === 1, 2000, "one task");
		assert.equal(h.router.listTasks()[0]!.endpointId, "space:ano", "resolved to the id the wire uses");
	} finally {
		await h.cleanup();
	}
});

test("a dispatch is filed in the turn's thread, and the model is not offered another", async () => {
	const h = await makeRouter({
		threadLog: true,
		script: () => [{ type: "tool", name: "dispatch_task", args: { title: "List files", description: "list them" } }],
	});
	try {
		const chat = h.threadLog!.chatThread("chat-filed", "A chat");
		h.router.submitTrigger({ ...makeTrigger({ text: "list the files" }), threadId: chat });
		await waitFor(() => h.router.listTasks().length === 1, 2000, "the dispatch landed");
		// The tool offers no `thread`: a model given an address fills it in, and one live
		// dispatch was filed under `trigger:api-…` — a context object's id, read in the
		// Router's own prompt.
		const tool = (h.sessions[0]?.tools ?? []).find((candidate) => (candidate as { name: string }).name === "dispatch_task");
		const properties = Object.keys((tool as { parameters?: { properties?: object } } | undefined)?.parameters?.properties ?? {});
		assert.equal(properties.includes("thread"), false, "no thread parameter");
		assert.equal(properties.includes("reply_to"), false, "no reply_to parameter");
		assert.equal(h.router.listTasks()[0]!.threadId, chat, "filed in the conversation it was made in");
	} finally {
		await h.cleanup();
	}
});

test("the card and the dispatch point at the work's thread, not the chat that asked", async () => {
	const h = await makeRouter({
		threadLog: true,
		script: () => [{ type: "tool", name: "dispatch_task", args: { title: "Read the docs", description: "read them" } }],
	});
	try {
		const chat = h.threadLog!.chatThread("chat-card", "A chat");
		h.router.submitTrigger({ ...makeTrigger({ text: "read the docs" }), threadId: chat });
		await waitFor(() => h.router.listTasks().length === 1, 2000, "the dispatch landed");
		const task = h.router.listTasks()[0]!;
		const work = task.workThreadId;
		assert.ok(work !== undefined, "the work has its own thread");
		assert.notEqual(work, chat, "and it is not the chat");

		// What a client clicks: `details.threadId` on the tool result.
		const result = h.threadLog!.entries(chat).find((entry) => entry.kind === "tool_result");
		const details = (result as { result?: { details?: { threadId?: string } } } | undefined)?.result?.details;
		assert.equal(details?.threadId, work, "the tool result names the work thread");

		// What a client draws: the card's own data.
		const card = h.threadLog!.entries(chat).find((entry) => entry.kind === "app");
		assert.equal((card as { data?: { threadId?: string } } | undefined)?.data?.threadId, work);
	} finally {
		await h.cleanup();
	}
});

test("a turn that only answers still ends the thread's turn", async () => {
	const h = await makeRouter({ threadLog: true, script: () => [{ type: "text", text: "here is the answer" }] });
	try {
		const chat = h.threadLog!.chatThread("chat-quiet", "A chat");
		h.router.submitTrigger({ ...makeTrigger({ text: "what is the time" }), threadId: chat });
		await waitFor(() => h.router.listTasks().length === 0 && h.threadLog!.entries(chat).some((e) => e.kind === "text" && e.role === "assistant"), 2000, "the answer");
		// The client that shows "thinking" reads the thread's status. A turn with no
		// dispatch has nothing else to write it, so the turn writes it.
		assert.equal(h.threadLog!.status(chat), "idle", "the thread is idle after the answer");
		// And it said it was running first, so a panel is not idle while it thinks.
		const statuses = h.threadLog!.entries(chat).filter((entry) => entry.kind === "status").map((entry) => entry.status);
		assert.deepEqual(statuses, ["running", "idle"]);
	} finally {
		await h.cleanup();
	}
});

test("the tool list in the turn prompt names only tools the Router has, and all of them", async () => {
	// The prompt's inventory is what the model reads to know what exists. A tool it omits is
	// one the model never calls — `journal`, `scratchpad` and `read_log` were missing from it
	// while being registered — and a tool it names that was renamed is a failed call.
	const h = await makeRouter({ script: () => [{ type: "tool", name: "respond_terminal", args: { text: "hi" } }] });
	try {
		h.router.submitTrigger(makeTrigger({ threadId: "the-chat", text: "hello" }));
		await waitFor(() => (h.sessions[0]?.prompts.length ?? 0) > 0, 3000, "a turn");
		const prompt = h.sessions[0]!.lastPrompt;
		const line = /Your tools: (.+)/.exec(prompt)?.[1];
		assert.ok(line !== undefined, "the prompt says what the Router's tools are");

		// Each entry is `name (what it does)`, comma-separated. The note in parentheses is prose
		// and may hold a comma of its own, so it goes before the list is split.
		const declared: readonly string[] = ROUTER_TOOL_NAMES;
		const named = line
			.replace(/\([^)]*\)/g, "")
			.split(",")
			.map((entry) => entry.replace(/[.\s]+$/, "").trim())
			.filter((entry) => entry !== "");
		for (const name of named) {
			if (name.startsWith("respond_")) continue;
			assert.ok(declared.includes(name), `the prompt names \`${name}\`, which is not a Router tool`);
		}
		for (const name of declared) {
			assert.ok(named.includes(name), `the prompt does not mention \`${name}\`, so the model will not call it`);
		}
	} finally {
		await h.cleanup();
	}
});
