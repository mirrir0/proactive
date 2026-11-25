/**
 * A scripted model: a real `Models` over a provider that answers from a script, so the durable
 * run layer can be exercised end to end with no network, no key and no timing.
 *
 * The script is per request, and it sees the transcript's messages, so a test can decide by turn
 * ("the first request answers with a tool call, the second with the answer") exactly as a model
 * would. Nothing here is a stand-in for scheduling: the Harness, its tasks and its commits are
 * the real ones.
 */

import {
	createAssistantMessageEventStream,
	createModels,
	type Api,
	type AssistantMessage,
	type JsonObject,
	type Model,
	type Provider,
	type Usage,
} from "@earendil-works/pi-ai";

/** One thing the model says: text, a tool call, or both, and how the turn ends. */
export type ModelReply = {
	text?: string;
	toolCalls?: Array<{ name: string; arguments: Record<string, unknown> }>;
};

/** What a request looks like to the script: the messages the Harness sent. */
export interface ModelRequest {
	/** The request number, from 1. */
	turn: number;
	/** Roles and text of what the model was given, flattened for assertions. */
	messages: Array<{ role: string; text: string }>;
}

export type ModelScript = (request: ModelRequest) => ModelReply | Promise<ModelReply>;

export interface ScriptedModelsOptions {
	script: ModelScript;
	/** The provider and model id a test names in `configure()`. */
	providerId?: string;
	modelId?: string;
	/** Throw on this request instead of answering, to exercise a failed run. */
	failOn?: number;
}

const ZERO_USAGE: Usage = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

export interface ScriptedModels {
	models: ReturnType<typeof createModels>;
	model: Model<Api>;
	/** Every request the model was given, in order. */
	requests: ModelRequest[];
}

export function scriptedModels(options: ScriptedModelsOptions): ScriptedModels {
	const providerId = options.providerId ?? "scripted";
	const modelId = options.modelId ?? "scripted-1";
	const requests: ModelRequest[] = [];

	const model: Model<Api> = {
		id: modelId,
		name: "Scripted model",
		api: "openai-completions",
		provider: providerId,
		baseUrl: "http://scripted.invalid",
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		reasoning: false,
		contextWindow: 200_000,
		maxTokens: 8_192,
	};

	const answer = (reply: ModelReply, stopReason: AssistantMessage["stopReason"]): AssistantMessage => ({
		role: "assistant",
		content: [
			...(reply.text === undefined ? [] : [{ type: "text" as const, text: reply.text }]),
			...(reply.toolCalls ?? []).map((call, index) => ({
				type: "toolCall" as const,
				id: `call-${String(index)}-${String(requests.length)}`,
				name: call.name,
				arguments: call.arguments as JsonObject,
			})),
		],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: ZERO_USAGE,
		stopReason,
		timestamp: Date.now(),
	});

	// `stream(model, context, options)`: the context is the second argument, and it is the transcript.
	const stream = (_model: unknown, context: unknown, _options?: unknown) => {
		const eventStream = createAssistantMessageEventStream();
		const turn = requests.length + 1;
		requests.push({ turn, messages: flatten(context) });
		void (async () => {
			try {
				if (options.failOn === turn) throw new Error(`scripted failure on request ${String(turn)}`);
				const reply = await options.script({ turn, messages: requests[turn - 1]?.messages ?? [] });
				const message = answer(reply, (reply.toolCalls ?? []).length > 0 ? "toolUse" : "stop");
				eventStream.push({ type: "start", partial: message });
				eventStream.end(message);
			} catch (err) {
				const message = { ...answer({ text: "" }, "error"), errorMessage: (err as Error).message };
				eventStream.push({ type: "error", reason: "error", error: message });
				eventStream.end(message);
			}
		})();
		return eventStream;
	};

	const provider: Provider = {
		id: providerId,
		name: "Scripted",
		auth: {
			apiKey: {
				name: "Scripted key",
				resolve: async () => ({ auth: { apiKey: "scripted" }, source: "scripted" }),
			},
		},
		getModels: () => [model],
		stream: stream as Provider["stream"],
		streamSimple: stream as Provider["streamSimple"],
	};

	const models = createModels();
	models.setProvider(provider);
	return { models, model, requests };
}

/** The transcript as role and text, so a script or an assertion can read it without the shapes. */
function flatten(context: unknown): Array<{ role: string; text: string }> {
	const messages = (context as { messages?: unknown } | null)?.messages;
	if (!Array.isArray(messages)) return [];
	const out: Array<{ role: string; text: string }> = [];
	for (const entry of messages) {
		const message = entry as { role?: unknown; content?: unknown };
		if (typeof message.role !== "string") continue;
		out.push({ role: message.role, text: textOf(message.content) });
	}
	return out;
}

function textOf(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.map((block) => {
			const item = block as { type?: unknown; text?: unknown };
			return typeof item.text === "string" ? item.text : "";
		})
		.join("");
}
