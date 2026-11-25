/**
 * Top-level composition: channels, Router, Workers (ADR 0001), the trigger system,
 * durable state, the control channel, the watchdog and telemetry.
 */

import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { homedir } from "node:os";
import { join } from "node:path";
import { statSync } from "node:fs";
import type { SuperAgentConfig, Trigger } from "./types.ts";
import { DEFAULT_CONFIG } from "./types.ts";
import type { Channel, ChannelEvent, ChannelKind } from "./channels/types.ts";
import { ContextManager } from "./context.ts";
import { ThreadManager } from "./thread.ts";
import { TriggerSystem, resolvePolicies } from "./trigger.ts";
import { RouterLayer } from "./router.ts";
import { Watchdog } from "./watchdog.ts";
import { ControlServer } from "./ipc.ts";
import { ProcessManager, type WorkerSpawner } from "./process-manager.ts";
import { McpConfigWatcher } from "./mcp-watcher.ts";
import type { McpConfig } from "./mcp.ts";
import {
	formatMcpChangedText,
	type McpCatalogEntry,
	type McpDiff,
	type McpServerReport,
} from "./mcp-catalog.ts";
import { MirStore, type StoredEvent } from "./store.ts";
import { LlmSemanticJudge, ADMIT_ALL_JUDGE, type SemanticJudge } from "./policy.ts";
import { metrics, log, startMetricsServer, type MetricsServerHandle } from "./telemetry.ts";
import { secrets, redactSecrets } from "./security.ts";
import { HandsHub } from "./hands/hub.ts";
import { HandsServer } from "./hands/server.ts";
import { BrainServer } from "./api/server.ts";
import { AnomalousChannel } from "./channels/anomalous.ts";
import type { BrainHost } from "./api/protocol.ts";
import { ThreadLog, newThreadId } from "./threadlog.ts";
import { Journal } from "./journal.ts";
import { AppServer } from "./mcp-app/server.ts";
import { instanceFile, removeInstance, writeInstance } from "./instance.ts";
import { hashToken } from "./hands/protocol.ts";
import { RunLayer } from "./run.ts";
import { HandsClient } from "./hands/client.ts";
import { handEnvFor } from "./hand-doc.ts";
import { toRunTools } from "./run-tools.ts";
import type { RunFactory } from "./router.ts";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { DashboardServer } from "./dashboard/server.ts";
import type { HandStatus } from "./hands/protocol.ts";
import type { HarnessOptions } from "@earendil-works/pi-durable";

export interface SuperAgentDeps {
	channels: Channel[];
	processManager?: WorkerSpawner;
	onTurnComplete?: () => void;
	/** Injectable run layer (tests): the production one opens a Harness over the daemon's storage. */
	runs?: RunFactory;
	/** Injectable model runtime + model (tests). When given, no provider is contacted. */
	modelRuntime?: any;
	model?: any;
}

export class SuperAgent {
	private readonly deps: SuperAgentDeps;
	private modelRuntime!: ModelRuntime;
	/** The durable run layer: one conversation per Thread, over the daemon's own storage. */
	private readonly config: SuperAgentConfig;
	private readonly store: MirStore;
	/** When this brain came up, for the dashboard's uptime. */
	private readonly startedWhen = Date.now();
	private readonly context: ContextManager;
	private readonly threads: ThreadManager;
	private triggerSystem!: TriggerSystem;
	private readonly processManager: WorkerSpawner;
	private router: RouterLayer | null = null;
	private watchdog: Watchdog | null = null;
	private control: ControlServer | null = null;
	private mcpWatcher: McpConfigWatcher | null = null;
	/** Unsubscribes this brain from the stack's MCP answers, when that is the source. */
	private stopMcpServers: (() => void) | null = null;
	private metricsServer: MetricsServerHandle | null = null;
	private handsHub: HandsHub | null = null;
	/** The daemon's own way in to the hub: a conversation's files are on a hand, so the Harness needs one. */
	private handsClient: HandsClient | null = null;
	private handsServer: HandsServer | null = null;
	private apiServer: BrainServer | null = null;
	/** Its `deliver` writes the answer into the chat's thread. */
	private anomalousChannel: AnomalousChannel | null = null;
	private readonly threadLog: ThreadLog;
	/** What the Router remembers about each conversation, in git. */
	private readonly journal: Journal;
	/** Where each hand's folder is, as the host that started it told us. */
	private readonly handRoots = new Map<string, string[]>();

	/** This brain's views, for a client that renders MCP Apps. Off unless configured. */
	private appServer: AppServer | null = null;
	/** The dashboard, for a person looking at what this brain is doing. */
	private dashboard: DashboardServer | null = null;
	private housekeepingTimer: NodeJS.Timeout | null = null;
	/** Daemon-side MCP tool catalog (merged from worker `mcp_catalog` reports). */
	private readonly mcpCatalog = new Map<string, McpCatalogEntry>();
	private model: any = null;
	private started = false;
	private _onTurnComplete: (() => void) | null;

	constructor(config: Partial<SuperAgentConfig> = {}, deps: SuperAgentDeps) {
		this.deps = deps;
		this.config = {
			...DEFAULT_CONFIG,
			...config,
			sessionDir: config.sessionDir ?? join(homedir(), ".local", "share", "mir", "router.session"),
			queueDir: config.queueDir ?? join(homedir(), ".local", "share", "mir", "queue"),
			socketPath: config.socketPath ?? join(homedir(), ".local", "share", "mir", "daemon.sock"),
			workerSessionDir:
				config.workerSessionDir ?? join(homedir(), ".local", "share", "mir", "worker-state"),
			stateDir: config.stateDir ?? join(homedir(), ".local", "share", "mir", "state"),
		};
		this.store = MirStore.open(this.config.stateDir);
		this.threadLog = new ThreadLog({ store: this.store, log });
		// The journal is a git working tree beside the store, so a conversation's
		// memory has a history a post-mortem can read.
		this.journal = new Journal({ dir: join(this.config.stateDir, "journal"), log });
		this.threads = new ThreadManager(this.store);
		this.context = new ContextManager({
			store: this.store,
			retention: this.config.objectRetention,
		});
		this.triggerSystem = new TriggerSystem(this.threads, {
			policies: resolvePolicies(this.config.triggerPolicies),
		});
		this.processManager =
			deps.processManager ?? new ProcessManager(join(this.config.stateDir, "specs"));
		this._onTurnComplete = deps.onTurnComplete ?? null;
	}

	getConfig(): SuperAgentConfig {
		return this.config;
	}

	async init(): Promise<void> {
		secrets.addFromEnv();

		if (this.deps.modelRuntime) {
			// Injected runtime (tests): no provider is contacted.
			this.modelRuntime = this.deps.modelRuntime;
			this.model = this.deps.model ?? {};
		} else {
			const apiKey = process.env.OPENROUTER_API_KEY;
			if (!apiKey) throw new Error("OPENROUTER_API_KEY is not set");
			secrets.add("OPENROUTER_API_KEY", apiKey);
			this.modelRuntime = await ModelRuntime.create();
			await this.modelRuntime.setRuntimeApiKey("openrouter", apiKey);
			await this.modelRuntime.getAvailable("openrouter");
			// Cap max_tokens: pi otherwise sends none, and OpenRouter reserves the
			// model's whole context window, which 402s on a small balance.
			const originalStream = (this.modelRuntime as any).streamSimple.bind(this.modelRuntime);
			(this.modelRuntime as any).streamSimple = (model: any, ctx: any, opts: any) =>
				originalStream(model, ctx, { ...opts, maxTokens: this.config.maxTokens });

			this.model = this.modelRuntime.getModel("openrouter", this.config.modelId);
			if (!this.model) throw new Error(`model not found: ${this.config.modelId}`);
		}
		this.applyProviderRouting(this.model);

		// Semantic admission (slow path).
		let judge: SemanticJudge = ADMIT_ALL_JUDGE;
		if (this.config.semanticFilter.enabled) {
			const judgeModelId = this.config.semanticFilter.modelId ?? this.config.fastModelId;
			const judgeModel = this.modelRuntime.getModel("openrouter", judgeModelId) ?? this.model;
			this.applyProviderRouting(judgeModel);
			judge = new LlmSemanticJudge({
				modelRuntime: this.modelRuntime,
				model: judgeModel,
				maxTokens: 200,
				maxPerMinute: this.config.semanticFilter.maxJudgementsPerMinute,
			});
		}
		this.triggerSystem = new TriggerSystem(this.threads, {
			policies: resolvePolicies(this.config.triggerPolicies),
			judge,
			semanticPolicies: this.config.semanticFilter.policies,
			semanticEnabled: this.config.semanticFilter.enabled,
		});
	}

	private applyProviderRouting(model: any): void {
		if (!this.config.providerRouting || !model) return;
		model.compat = { ...(model.compat ?? {}), openRouterRouting: this.config.providerRouting };
	}

	providerRoutingLabel(): string {
		const r = this.config.providerRouting;
		if (!r) return "default";
		const parts: string[] = [];
		if (r.only) parts.push(`only=${r.only.join(",")}`);
		if (r.quantizations) parts.push(`quant=${r.quantizations.join(",")}`);
		if (r.allow_fallbacks === false) parts.push("no-fallbacks");
		return parts.join(" ") || "default";
	}

	async start(): Promise<void> {
// A killed daemon leaves rows `running` and nothing settles them: started is not running.
		const stale = this.store.revokeStaleEndpoints(this.config.hands.staleAfterMs);
		if (stale.length > 0) log.info("hands nobody brought in a while were revoked", { hands: stale });
		const settled = this.store.settleInterrupted();
		if (settled > 0) {
			log.warn("tasks interrupted by a daemon restart were settled", { tasks: settled });
			metrics.counter("mir_tasks_interrupted_total", settled);
		}

		if (this.started) return;
		this.started = true;

		// Control channel: workers connect here and report back.
		this.control = new ControlServer(this.config.socketPath, {
			onWorkerMessage: (workerId, msg) => {
				switch (msg.type) {
					case "hello":
						this.router?.handleWorkerHello(workerId);
						break;
					case "status":
					case "heartbeat":
						this.router?.handleWorkerStatus(workerId, msg.status, msg.progress);
						break;
					case "conclusion":
						void this.router
							?.handleWorkerConclusion(workerId, msg.text)
							.catch((err: unknown) =>
								log.warn("could not deliver a conclusion", { worker: workerId, error: (err as Error).message }),
							);
						break;
					case "release":
						this.router?.handleWorkerRelease(workerId, msg.eventId, msg.reason);
						break;
					case "unsubscribe":
						this.router?.handleWorkerUnsubscribe(workerId, msg.threadId, msg.reason);
						break;
					case "mcp_catalog":
						this.mergeMcpCatalog(msg);
						break;
					case "tool_call":
						this.router?.handleWorkerToolCall(workerId, msg.toolCallId, msg.toolName, msg.args);
						break;
					case "tool_result":
						this.router?.handleWorkerToolResult(workerId, msg.toolCallId, msg.isError, msg.result);
						break;
					case "dispatch_child": {
						// A Worker asked for a check and is blocked on the answer. The task it
						// belongs to is the parent — not the worker id, which is a process.
						const parent = this.router?.taskForWorker(workerId);
						if (parent === undefined) {
							this.control?.sendChildResult(workerId, msg.requestId, false, "this worker has no task");
							break;
						}
						void this.router!
							.dispatchChildTask(parent.id, {
								title: msg.title,
								description: msg.description,
								...(msg.instructions === undefined ? {} : { instructions: msg.instructions }),
							})
							.then((answer) => this.control?.sendChildResult(workerId, msg.requestId, answer.ok, answer.text))
							.catch((err: unknown) =>
								this.control?.sendChildResult(workerId, msg.requestId, false, (err as Error).message),
							);
						break;
					}
					case "stop_child":
						void this.router
							?.stopChild(workerId, msg.taskId)
							.then((result) => this.control?.sendStopResult(workerId, msg.requestId, result.ok, result.error))
							.catch((err: unknown) =>
								this.control?.sendStopResult(workerId, msg.requestId, false, (err as Error).message),
							);
						break;
					case "message": {
						const result = this.router?.routeMessage(workerId, msg.to, redactSecrets(msg.text));
						if (result !== undefined && !result.ok) {
							log.info("a message between agents was not delivered", { to: msg.to, error: result.error });
						}
						break;
					}
					case "delta":
						// A worker never talks to a user directly — but its thread does, so
						// its output is the thread's log, coalesced (handleWorkerDelta).
						this.router?.handleWorkerDelta(workerId, redactSecrets(msg.text));
						break;
				}
			},
			onWorkerDisconnect: (workerId) => {
				this.router?.handleWorkerDisconnect(workerId);
			},
		});
		await this.control.start();

		// Hands: the execution environments tasks run on. Registered before the
		// Router so the first dispatch already sees them.
		if (this.config.hands.enabled) {
			const handsLog = log.child({ component: "hands" });
			this.handsHub = new HandsHub({
				store: this.store,
				log: handsLog,
				heartbeatMs: this.config.hands.heartbeatMs,
				offlineGraceMs: this.config.hands.offlineGraceMs,
				requestTimeoutMs: this.config.hands.requestTimeoutMs,
			});
			this.handsHub.start();
			this.handsServer = new HandsServer({
				hub: this.handsHub,
				store: this.store,
				log: handsLog,
				host: this.config.hands.host,
				port: this.config.hands.port,
				enabled: this.config.hands.port > 0,
				tls:
					this.config.hands.tlsCert && this.config.hands.tlsKey
						? { cert: this.config.hands.tlsCert, key: this.config.hands.tlsKey }
						: undefined,
				socketPath: this.handsSocketPath(),
			});
			await this.handsServer.start();
		}

		// The door a display connects to. Started once the hands are up, so its
		// first `ready` frame can say what this brain can reach.
		if (this.config.api.socketPath !== "") {
			if (this.config.api.token === "") {
				throw new Error(
					"MIR_API_SOCKET is set but MIR_API_TOKEN is not: a brain that serves threads to anyone who can open a socket is not one to start",
				);
			}
			this.apiServer = new BrainServer({
				socketPath: this.config.api.socketPath,
				token: this.config.api.token,
				...(this.config.api.secret === undefined ? {} : { secret: this.config.api.secret }),
				...(this.config.api.member === undefined ? {} : { member: this.config.api.member }),
				host: this.brainHost(),
				log,
			});
			await this.apiServer.start();
		}

// With a stack the servers are fetched and polled; without one, the file watcher is the source.
		if (this.config.mcpServers !== undefined) {
			// Ask before the Router exists: the first Worker spawned is given this
			// answer, and a Worker that booted with nothing would keep nothing.
			await this.config.mcpServers.refresh();
			this.stopMcpServers = this.config.mcpServers.onChange((diff, config) =>
				this.handleMcpConfigChanged(diff, config),
			);
			this.config.mcpServers.start();
		} else {
			this.mcpWatcher = new McpConfigWatcher(this.config.mcpConfigPath, (diff) =>
				this.handleMcpConfigChanged(diff),
			);
			this.mcpWatcher.start();
		}

// Before the Router, because the Router builds `respond_anomalous` from it.
		if (this.config.api.socketPath !== "") {
			this.anomalousChannel = new AnomalousChannel({
				deliver: (target, text) => {
					// A reply to a thread goes where the thread is; one to a chat goes to
					// the thread that chat shows. Both end as the same entry.
					const threadId =
						target.threadId ?? (target.chatId === undefined ? undefined : this.threadLog.chatThread(target.chatId));
					if (threadId === undefined) return;
					const entry = this.threadLog.append(threadId, { kind: "text", role: "assistant", text });
					this.apiServer?.publish(threadId, entry);
				},
			});
			await this.anomalousChannel.start((event) => {
				this.router?.submitTrigger({
					id: event.id,
					channelId: event.channelId,
					kind: "anomalous",
					text: event.text,
					receivedAt: event.receivedAt,
					threadId: event.threadId,
					replyTo: event.replyTo,
					...(event.from === undefined ? {} : { metadata: { user: event.from } }),
					...(event.metadata?.["hand"] === undefined ? {} : { hand: event.metadata["hand"] }),
				});
			});
		}

// Only with a port, and never without a token — the same rule as the client API.
		if (this.config.mcpApp.port > 0) {
			if (this.config.mcpApp.token === "") {
				log.warn("mcp app server not started: no token", { hint: "set MIR_API_TOKEN" });
			} else {
				this.appServer = new AppServer({
					host: this.config.mcpApp.host,
					port: this.config.mcpApp.port,
					token: this.config.mcpApp.token,
					log,
					name: "mir",
					version: "1.0.0",
					workStatus: (taskId) => this.cardData(taskId),
					stopWork: async (taskId) => {
						try {
							await this.router?.stopTask(taskId, "stopped from the card");
							return { ok: true };
						} catch (err) {
							return { ok: false, error: (err as Error).message };
						}
					},
				});
				await this.appServer.start().catch((err: unknown) => {
					this.appServer = null;
					log.warn("mcp app server could not start", { error: (err as Error).message });
				});
			}
		}

		// Before a task can fail on it: whether this machine can start a worker at all.
		if (this.processManager instanceof ProcessManager) this.processManager.preflight();

		this.router = await RouterLayer.create({
			// The run layer closes over the Router's tools, so the Router makes it; this is
			// where a durable Harness over the daemon's own storage comes from.
			runs: async (tools, instructions) => {
				if (this.deps.runs !== undefined) return this.deps.runs(tools, instructions);
				const runs = await RunLayer.open({
					storage: await openNodeSqliteStorage(join(this.config.stateDir, "runs.sqlite")),
					models: this.modelRuntime,
					model: { provider: this.model.provider, modelId: this.model.id },
					tools: toRunTools(tools),
					instructions,
					...(this.config.routerTurnTimeoutMs > 0 ? { streamTimeoutMs: this.config.routerTurnTimeoutMs } : {}),
					// A conversation runs where its `mir.hand` says; a conversation with none has no files.
					...(this.config.hands.enabled ? { env: this.handEnv } : {}),
				});
				return runs;
			},
			config: this.config,
			context: this.context,
			threads: this.threads,
			channels: this.channels(),
			processManager: this.processManager,
			store: this.store,
			onTurnComplete: this._onTurnComplete ?? (() => {}),
			getMcpCatalog: () => [...this.mcpCatalog.values()],
			control: {
				abort: (workerId, reason) => this.control?.abort(workerId, reason) ?? false,
				isConnected: (workerId) => this.control?.isConnected(workerId) ?? false,
			},
			sendEventToWorker: (workerId, event) => this.control?.sendEvent(workerId, event) ?? false,
			sendToWorker: (workerId, from, text) => this.control?.sendMessage(workerId, from, text) ?? false,
			mcpServers: this.config.mcpServers,
			hands: this.handsHub
				? {
						socketPath: this.handsSocketPath(),
// The hub's status plus the client's roots: a remote hand reports none of its own.
						listHands: () => this.handsWithRoots(),
					}
				: undefined,
			handRoots: (endpointId) => this.handRoots.get(endpointId)?.[0],
			threadLog: this.threadLog,
			journal: this.journal,
			publishEntry: (threadId, entry) => {
				this.apiServer?.publish(threadId, entry);
// Now, not at the next tick: a log pane that lags is a log pane somebody refreshes.
				this.dashboard?.publish(threadId, entry);
			},
			onOrphanedWorker: (workerId, taskId) => {
				log.warn("orphaned worker from previous daemon generation", { worker: workerId, task: taskId });
				void this.processManager.killWorker(taskId).catch(() => {});
			},
		});

		this.watchdog = await Watchdog.create({
			modelRuntime: this.modelRuntime,
			model: this.model,
			config: this.config,
			router: this.router,
			store: this.store,
			triggerSystem: this.triggerSystem,
		});
		this.watchdog.start();

		if (this.config.metricsPort > 0) {
			this.metricsServer = await startMetricsServer(this.config.metricsPort, this.config.metricsHost);
			log.info("metrics endpoint listening", { port: this.metricsServer.port, host: this.config.metricsHost });
		}

		// The dashboard: the same brain, for a person rather than a client. Off
		// unless a port is set, and never without a token.
		if (this.config.dashboard.port > 0) {
			if (this.config.dashboard.token === "") {
				log.warn("dashboard not started: no token", { hint: "set MIR_API_TOKEN" });
			} else {
				this.dashboard = new DashboardServer({
					host: this.config.dashboard.host,
					port: this.config.dashboard.port,
					token: this.config.dashboard.token,
					log,
					agent: "mir",
					state: () => this.dashboardState(),
					stopTask: async (taskId) => {
						await this.router?.stopTask(taskId, "stopped from the dashboard");
					},
					entries: (threadId, since, limit) => this.threadLog.entries(threadId, since, limit),
					threadStatus: (threadId) => this.threadLog.status(threadId),
				});
				await this.dashboard.start().catch((err: unknown) => {
					this.dashboard = null;
					log.warn("dashboard could not start", { error: (err as Error).message });
				});
			}
		}

// Written once the listeners are up: a record that arrives first is a record that lies.
		if (this.config.api.socketPath !== "") {
			writeInstance(this.config.paths, {
				socket: this.config.api.socketPath,
				token: this.config.api.token,
				pid: process.pid,
				startedAt: Date.now(),
				protocol: 1,
				...(this.config.hands.port > 0 ? { hands: { port: this.config.hands.port } } : {}),
				...(this.dashboard === null || this.dashboard === undefined ? {} : { dashboard: { port: this.dashboard.port } }),
			});
			log.info("instance record written", { file: instanceFile(this.config.paths) });
		}

		this.housekeepingTimer = setInterval(() => this.housekeeping(), 60 * 60_000);
		this.housekeepingTimer.unref();

		// Replay anything the previous generation had not finished.
		await this.replayPendingEvents();
		this.refreshGauges();

		log.info("daemon online", {
			model: this.config.modelId,
			fastModel: this.config.fastModelId,
			routing: this.providerRoutingLabel(),
			channels: this.channels().map((c) => c.id),
			semanticFilter: this.config.semanticFilter.enabled,
			stateDir: this.config.stateDir,
		});
	}

	private refreshGauges(): void {
		const counts = this.store.counts();
		for (const [name, value] of Object.entries(counts)) metrics.gauge(`mir_store_${name}`, value);
		if (this.control) metrics.gauge("mir_worker_connections", this.control.connectionCount());
		if (this.router) {
			const status = this.router.status();
			metrics.gauge("mir_router_queue_depth", status.queueDepth);
			metrics.gauge("mir_tasks_dispatch_queue", status.dispatchQueue);
		}
		// The Harness's database is pruned by nothing, and the library has no delete path (ADR 0009).
		// Observed hourly so growth is a number before it is a full disk.
		metrics.gauge("mir_runs_db_bytes", sizeOf(join(this.config.stateDir, "runs.sqlite")));
	}

	private housekeeping(): void {
		try {
			const prunedEvents = this.store.pruneEvents(this.config.eventRetentionMs);
			const prunedObjects = this.store.pruneObjects(this.config.objectRetention);
			const prunedTasks = this.router?.pruneTasks(500) ?? 0;
			if (prunedEvents || prunedObjects || prunedTasks) {
				log.info("housekeeping pruned state", {
					events: prunedEvents,
					objects: prunedObjects,
					tasksInMemory: prunedTasks,
				});
			}
			this.refreshGauges();
		} catch (err) {
			log.error("housekeeping failed", { error: (err as Error).message });
		}
	}

	/** Authoritative for the servers it covers; servers absent from it are left alone. */
	private mergeMcpCatalog(report: { servers: McpServerReport[]; tools: McpCatalogEntry[] }): void {
		for (const s of report.servers) {
			for (const [name, entry] of this.mcpCatalog) {
				if (entry.server === s.name) this.mcpCatalog.delete(name);
			}
		}
		for (const tool of report.tools) this.mcpCatalog.set(tool.name, tool);
		const ok = report.servers.filter((s) => s.ok).length;
		log.debug("mcp catalog report", {
			tools: report.tools.length,
			servers: `${ok}/${report.servers.length}`,
			cache: this.mcpCatalog.size,
		});
	}

	/** Watcher callback: prune stale cache entries and signal all workers to hot-reload. */
	private handleMcpConfigChanged(diff: McpDiff, config?: McpConfig): void {
		for (const server of new Set([...diff.removed, ...diff.changed, ...diff.failed])) {
			for (const [name, entry] of this.mcpCatalog) {
				if (entry.server === server) this.mcpCatalog.delete(name);
			}
		}
		const text = formatMcpChangedText(diff);
		const sent =
			this.control?.broadcast({
				type: "system",
				kind: "mcp_changed",
				text,
				added: diff.added,
				removed: diff.removed,
				changed: diff.changed,
				failed: diff.failed,
				...(config === undefined ? {} : { config }),
			}) ?? 0;
		log.info("mcp config change broadcast", {
			workers: sent,
			added: diff.added,
			removed: diff.removed,
			changed: diff.changed,
			failed: diff.failed,
		});
	}

	private kindOf(channelId: string): ChannelKind {
		return this.channels().find((c) => c.id === channelId)?.kind ?? "http";
	}

	private channelFor(channelId: string): Channel | undefined {
		return this.channels().find((c) => c.id === channelId);
	}

	/** An Event arrived on a Channel. Authenticate, dedupe, filter, route. */
	async submitEvent(event: ChannelEvent): Promise<void> {
		try {
			if (!this.router) return;
			const channel = this.channelFor(event.channelId);

			// Transport-level admission (bad signature, foreign owner, …).
			const verdict = channel?.verify?.(event);
			if (verdict && !verdict.ok) {
				metrics.counter("mir_events_rejected_total", 1, { channel: event.channelId });
				log.warn("rejected event", { channel: event.channelId, reason: verdict.reason });
				return;
			}

			const inserted = this.store.insertEvent({
				id: event.id,
				channelId: event.channelId,
				threadId: event.threadId,
				from: event.from,
				text: event.text,
				payload: event.payload,
				replyTo: event.replyTo,
				receivedAt: event.receivedAt,
				status: "pending",
				attempts: 0,
			});
			let attempts = 0;
			if (!inserted) {
				const existing = this.store.getEvent(event.id);
				// A duplicate that already reached a terminal state is dropped; one that
				// is still pending is a replay after a crash and must be processed.
				if (!existing || existing.status !== "pending") {
					metrics.counter("mir_events_duplicate_total", 1, { channel: event.channelId });
					log.debug("duplicate event dropped", { event: event.id });
					return;
				}
				attempts = existing.attempts;
			}
			metrics.counter("mir_events_received_total", 1, { channel: event.channelId });

			const trigger: Trigger = {
				id: event.id,
				channelId: event.channelId,
				kind: this.kindOf(event.channelId),
				text: event.text,
				payload: event.payload,
				receivedAt: event.receivedAt,
				threadId: event.threadId,
				replyTo: event.replyTo,
				metadata: event.metadata,
				attempts,
			};

			const route = await this.triggerSystem.process(trigger);

			if (route.targets.length === 0) {
				this.store.markEvent(event.id, "ignored", route.reason);
				metrics.counter("mir_events_ignored_total", 1, { stage: route.stage });
				log.debug("event ignored", { event: event.id, reason: route.reason, stage: route.stage });
				return;
			}

			// Fast path: fan out to EVERY subscribed worker.
			const workerTargets = route.targets.filter((t) => t.startsWith("worker:"));
			if (workerTargets.length > 0) {
				let delivered = 0;
				for (const target of workerTargets) {
					const workerId = target.slice("worker:".length);
					if (this.control?.sendEvent(workerId, event)) {
						delivered++;
					} else {
						// Worker is gone: drop the stale subscription so the next event
						// cold-starts at the Router instead of vanishing.
						log.warn("subscribed worker unreachable; unsubscribing", {
							worker: workerId,
							thread: route.thread.id,
						});
						this.threads.unsubscribe(workerId, route.thread.id);
					}
				}
				if (delivered > 0) {
					this.store.markEvent(event.id, "delivered");
					metrics.counter("mir_events_passthrough_total", 1, { workers: String(delivered) });
					return;
				}
				// Every subscriber was stale: fall through to the Router.
			}

			this.store.markEvent(event.id, "routed");
			this.router.submitTrigger(trigger);
		} catch (err) {
			log.error("submitEvent failed", { event: event.id, error: (err as Error).message });
			metrics.counter("mir_events_failed_total");
		}
	}

	/** Re-process events that a previous daemon generation left pending. */
	async replayPendingEvents(): Promise<number> {
		const pending = this.store.listPendingEvents(200);
		if (pending.length === 0) return 0;
		log.warn("replaying events left pending by a previous run", { count: pending.length });
		metrics.counter("mir_events_replayed_total", pending.length);
		for (const stored of pending) {
			await this.submitEvent(eventFromStored(stored));
		}
		return pending.length;
	}

	/** Public Task dispatch (CLI / tests). */
	async dispatchTask(title: string, description: string, threadId?: string): Promise<string> {
		if (!this.router) throw new Error("SuperAgent not started");
		const task = await this.router.dispatchTask({ title, description, threadId });
		return task.id;
	}

	getRouter(): RouterLayer | null {
		return this.router;
	}
	getWatchdog(): Watchdog | null {
		return this.watchdog;
	}
	getStore(): MirStore {
		return this.store;
	}
	getTriggerSystem(): TriggerSystem {
		return this.triggerSystem;
	}
	getContext(): ContextManager {
		return this.context;
	}
	getThreads(): ThreadManager {
		return this.threads;
	}
	currentModel(): string {
		return this.config.modelId;
	}
	set onTurnComplete(cb: (() => void) | null) {
		this._onTurnComplete = cb;
	}
	/** Read from the live map, so a view always answers with the state now. */
	private cardData(taskId: string) {
		const task = this.router?.listTasks().find((candidate) => candidate.id === taskId);
		if (task === undefined) return undefined;
		return {
			taskId: task.id,
			title: task.title,
			description: task.description,
			status: task.status,
			...(task.endpointId === undefined ? {} : { endpointId: task.endpointId }),
			...(task.result === undefined ? {} : { result: task.result }),
			...(task.error === undefined ? {} : { error: task.error }),
			createdAt: task.createdAt,
		};
	}

	/** Assembled from the readers the brain already has, so the page cannot disagree with it. */
	private dashboardState() {
		const snapshot = metrics.snapshot();
		return {
			agent: "mir",
			identity: this.router ? "brain" : "starting",
			startedAt: this.startedWhen,
			threads: this.threadLog.summaries(200).map((thread) => ({
				id: thread.id,
				name: thread.name,
				status: thread.status,
				...(thread.channelId === undefined ? {} : { channelId: thread.channelId }),
				seq: thread.seq,
				lastEventAt: thread.lastEventAt,
			})),
			tasks: [...(this.router?.listTasks() ?? [])]
				.sort((a, b) => b.createdAt - a.createdAt)
				.map((task) => ({
					id: task.id,
					title: task.title,
					description: task.description,
					status: task.status,
					...(task.threadId === undefined ? {} : { threadId: task.threadId }),
					...(task.workerId === undefined ? {} : { workerId: task.workerId }),
					...(task.endpointId === undefined ? {} : { endpointId: task.endpointId }),
					...(task.result === undefined ? {} : { result: task.result }),
					...(task.error === undefined ? {} : { error: task.error }),
					createdAt: task.createdAt,
					updatedAt: task.updatedAt,
				})),
			scratchpad: this.store
				.listScratchpad()
				.filter((item) => item.status === "open")
				.map((item) => ({
					id: item.id,
					kind: item.kind,
					text: item.text,
					...(item.threadId === undefined ? {} : { threadId: item.threadId }),
					createdAt: item.createdAt,
				})),
			hands: (this.handsHub?.listHands() ?? []).map((hand) => ({
				endpointId: hand.endpointId,
				name: hand.name,
				connected: hand.connected,
				running: hand.running,
				capabilities: hand.capabilities as unknown as Record<string, unknown>,
				policy: { maxConcurrent: hand.policy.maxConcurrent, roots: hand.policy.roots },
			})),
			metrics: { counters: snapshot.counters ?? {}, gauges: snapshot.gauges ?? {} },
			// The dashboard adds its own samples: the brain's registry is counters and
			// gauges, not a time series.
			history: [],
		};
	}

	listTasks() {
		return this.router?.listTasks() ?? [];
	}
	listWorkers() {
		return this.router?.listWorkers() ?? [];
	}
	getProcessManager(): WorkerSpawner {
		return this.processManager;
	}

	/** Unix socket brains use to reach the hands hub. */
	handsSocketPath(): string {
		return this.config.hands.socketPath || join(this.config.stateDir, "hands.sock");
	}

	/** The Harness's env hook: one conversation's files, on the hand its `mir.hand` names. */
	private readonly handEnv: NonNullable<HarnessOptions["env"]> = (target, context) =>
		handEnvFor(target, this.handsClientForHub(), context);

	/** The daemon's own client to the hub, made on first use and reused: a hand env per conversation. */
	private handsClientForHub(): HandsClient {
		this.handsClient ??= new HandsClient({ socketPath: this.handsSocketPath(), agent: "mir-daemon" });
		return this.handsClient;
	}

	/** Live hands (execution environments), for `mir hands` and the Router. */
	listHands(): HandStatus[] {
		return this.handsHub?.listHands() ?? [];
	}

	getHandsHub(): HandsHub | null {
		return this.handsHub;
	}

	/** `say` is the only write: it becomes a Trigger, exactly as any other channel's message would. */
	/** Every channel this daemon drives, the product's included when its API is on. */
	private channels(): Channel[] {
		return this.anomalousChannel === null ? this.deps.channels : [...this.deps.channels, this.anomalousChannel];
	}

	/** The hub's status plus the roots the client named: a remote hand's own policy is display only. */
	private handsWithRoots(): HandStatus[] {
		return (this.handsHub?.listHands() ?? []).map((hand) => {
			const roots = this.handRoots.get(hand.endpointId);
			return roots === undefined || hand.policy.roots.length > 0
				? hand
				: { ...hand, policy: { ...hand.policy, roots } };
		});
	}

	private brainHost(): BrainHost {
		return {
			listThreads: (filter) => {
				const summaries = this.threadLog.summaries(filter?.limit ?? 100).map((thread) => {
// A check's work thread is a child of its parent's work thread; a client draws the rail from it.
					const task = this.router?.listTasks().find((candidate) => candidate.workThreadId === thread.id);
					const parentTask =
						task?.parentTaskId === undefined ? undefined : this.router?.getTask(task.parentTaskId);
					const parentThreadId = parentTask?.workThreadId;
					return {
						...thread,
						...(parentThreadId === undefined ? {} : { parentThreadId }),
						...(task?.depth === undefined || task.depth === 0 ? {} : { depth: task.depth }),
					};
				});
				return filter?.status === undefined
					? summaries
					: summaries.filter((thread) => thread.status === filter.status);
			},
			chatThread: (chatId, title) => this.threadLog.chatThread(chatId, title),
			entries: (threadId, since) => this.threadLog.entries(threadId, since),
			status: (threadId) => this.threadLog.status(threadId),
			threadFacts: (threadId) => {
				const task = this.router?.listTasks().find((candidate) => candidate.workThreadId === threadId);
				if (task === undefined) return {};
				const parent = task.parentTaskId === undefined ? undefined : this.router?.getTask(task.parentTaskId);
				return {
					...(parent?.workThreadId === undefined ? {} : { parentThreadId: parent.workThreadId }),
					...(task.depth === undefined || task.depth === 0 ? {} : { depth: task.depth }),
				};
			},
			say: (threadId, content, hand) => {
				const eventId = `api-${crypto.randomUUID()}`;
// A thread with no chat is a work thread, and its message is a plain trigger.
				const chatId = this.threadLog.chatOf(threadId);
				if (this.anomalousChannel !== null && chatId !== undefined) {
					this.anomalousChannel.submit({
						chatId,
						threadId,
						text: content,
						eventId,
						...(hand === undefined ? {} : { hand }),
					});
					return;
				}
				this.router?.submitTrigger({
					id: eventId,
					channelId: "anomalous",
					kind: "anomalous",
					text: content,
					receivedAt: Date.now(),
					threadId,
					...(hand === undefined ? {} : { hand }),
				});
			},
			stop: (threadId) => {
				// A stop is a request, not a fact: the reply frame says the brain
				// accepted it, and what it stopped lands in the log as entries.
				void this.router
					?.stopThread(threadId, "stopped by a client")
					.catch((err: unknown) => log.warn("could not stop a thread", { thread: threadId, error: (err as Error).message }));
			},
			hands: () => this.handsWithRoots(),
			/** The brain owns the store, so it mints the token. What the hand may do is the hand's own policy. */
			addHand: (request) => {
				const token = `hand-${crypto.randomUUID()}`;
// The client's roots are the only ones the brain can tell a Worker about: a remote hand reports none.
				if (request.roots.length > 0) this.handRoots.set(request.handId, [...request.roots]);
				this.store.createEndpoint({
					id: request.handId,
					name: request.name ?? request.handId,
					tokenHash: hashToken(token),
					kind: "remote",
				});
				log.info("hand registered for a client", {
					hand: request.handId,
					roots: request.roots,
					fs: request.fs ?? "ro",
				});
				metrics.counter("mir_hands_registered_total");
				return { handId: request.handId, token, hubPort: this.handsServer?.port ?? 0 };
			},
		};
	}

	/** A thread id a client can use as an entity id (ULID), for a thread it is opening. */
	newThreadId(): string {
		return newThreadId();
	}

	async stop(): Promise<void> {
		if (this.housekeepingTimer) {
			clearInterval(this.housekeepingTimer);
			this.housekeepingTimer = null;
		}
		await this.anomalousChannel?.stop().catch(() => {});
		this.anomalousChannel = null;
		await this.apiServer?.stop().catch(() => {});
		this.apiServer = null;
		await this.appServer?.stop().catch(() => {});
		this.appServer = null;
		// The daemon is going away; a record left behind would send the next client
		// to a socket nobody answers.
		if (this.config.api.socketPath !== "") removeInstance(this.config.paths);
		await this.dashboard?.stop().catch(() => {});
		this.dashboard = null;
		await this.watchdog?.dispose();
		await this.handsServer?.stop();
		this.handsHub?.dispose();
		this.handsServer = null;
		this.handsHub = null;
		this.mcpWatcher?.stop();
		this.mcpWatcher = null;
		this.stopMcpServers?.();
		this.stopMcpServers = null;
		this.config.mcpServers?.stop();
		await this.router?.dispose();
		await this.control?.stop();
		await this.processManager.disconnect();
		await this.metricsServer?.close();
		this.metricsServer = null;
		this.store.close();
		this.started = false;
	}
}

function eventFromStored(stored: StoredEvent): ChannelEvent {
	return {
		id: stored.id,
		channelId: stored.channelId,
		threadId: stored.threadId,
		from: stored.from,
		text: stored.text,
		payload: stored.payload,
		replyTo: stored.replyTo,
		receivedAt: stored.receivedAt,
	};
}

/** A file's size, or 0 when it does not exist yet: a gauge that threw would hide every other one. */
function sizeOf(path: string): number {
	try {
		return statSync(path).size;
	} catch {
		return 0;
	}
}
