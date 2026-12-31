import { randomBytes } from "node:crypto";
import { isDeepStrictEqual } from "node:util";

import {
	createAssistantMessageEventStream,
	type Api,
	type AssistantMessage,
	type AssistantMessageEventStream,
	type JsonObject,
	type Message,
	type Model,
	type SimpleStreamOptions,
	type StopReason,
	type StreamFunction,
	type ToolCall,
	type ToolResultMessage,
	type TranscriptContext,
} from "@earendil-works/pi-ai";

import { configurationForReuse, conversationForReuse } from "../claude-code/reuse-context.ts";
import { addLiveProcess, getLiveProcess, removeLiveProcess, type LiveProcess } from "../claude-code/live-processes.ts";
import { openCodeRuntimeAllowed, parseOpenCodeModelId } from "./catalog.ts";
import { OPENCODE_SYSTEM_ENTRY, OPENCODE_TOOL_NAMESPACE, OpenCodeError } from "./constants.ts";
import { openCodeRuntimeDirectory, OpenCodeServiceError, serviceRuntime, type OpenCodeEvent, type OpenCodeRuntime, type OpenCodeTool } from "./runtime.ts";
import { toOpenCodeInput } from "./transcript.ts";

// OpenCode sessions owned by a run in this process; cleanup leaves them alone.
const liveSessions = new Set<string>();

export interface OpenCodeStreamOptions extends SimpleStreamOptions {
	/** Host-only authority for new work; not part of OpenCode configuration. */
	assertDispatch?: () => void;
}

const ABORT_MESSAGE = "Request was aborted";
const NO_STOP_MESSAGE = "OpenCode ended the step without a finish reason";

type McpContent = { type: "text"; text: string } | { type: "image"; data: string; mimeType: string };
type McpResult = { content: McpContent[]; isError?: boolean };

const FINISH: Record<string, StopReason> = { stop: "stop", length: "length", "tool-calls": "toolUse" };

function errorMessage(error: unknown): string {
	if (error && typeof error === "object" && "message" in error && typeof error.message === "string" && error.message) {
		const type = "type" in error && typeof error.type === "string" ? error.type : "";
		return type === "provider.free-limit" ? `OpenCode: ${error.message}` : error.message;
	}
	return "OpenCode request failed";
}

function toMcpResult(result: ToolResultMessage): McpResult {
	return {
		content: result.content.map((block): McpContent => block.type === "text"
			? { type: "text", text: block.text }
			: { type: "image", data: block.data, mimeType: block.mimeType }),
		isError: result.isError,
	};
}

function createOutput(model: Model<Api>): AssistantMessage {
	return {
		role: "assistant",
		content: [],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
		stopReason: "pending",
		timestamp: Date.now(),
	};
}

type Tokens = { input?: number; output?: number; reasoning?: number; cache?: { read?: number; write?: number } };

/** One Pi assistant message: one OpenCode model step. */
export class OpenCodeTurn {
	private readonly output: AssistantMessage;
	private readonly blocks = new Map<string, number>();
	started = false;
	finished = false;

	constructor(private readonly stream: AssistantMessageEventStream, model: Model<Api>) {
		this.output = createOutput(model);
	}

	getMessage(): AssistantMessage { return this.output; }

	start(): void {
		if (this.started) return;
		this.started = true;
		this.stream.push({ type: "start", partial: this.output });
	}

	/** A retried OpenCode step streams the whole response again. */
	reset(): void {
		this.output.content.splice(0);
		this.blocks.clear();
	}

	blockStart(kind: "text" | "thinking", ordinal: number): void {
		if (this.finished) return;
		this.start();
		const key = `${kind}:${ordinal}`;
		if (this.blocks.has(key)) return;
		const contentIndex = this.output.content.length;
		this.blocks.set(key, contentIndex);
		if (kind === "text") {
			this.output.content.push({ type: "text", text: "" });
			this.stream.push({ type: "text_start", contentIndex, partial: this.output });
		} else {
			this.output.content.push({ type: "thinking", thinking: "" });
			this.stream.push({ type: "thinking_start", contentIndex, partial: this.output });
		}
	}

	delta(kind: "text" | "thinking", ordinal: number, delta: string): void {
		if (this.finished || !delta) return;
		if (!this.blocks.has(`${kind}:${ordinal}`)) this.blockStart(kind, ordinal);
		const contentIndex = this.blocks.get(`${kind}:${ordinal}`)!;
		const block = this.output.content[contentIndex];
		if (block?.type === "text" && kind === "text") {
			block.text += delta;
			this.stream.push({ type: "text_delta", contentIndex, delta, partial: this.output });
		} else if (block?.type === "thinking" && kind === "thinking") {
			block.thinking += delta;
			this.stream.push({ type: "thinking_delta", contentIndex, delta, partial: this.output });
		}
	}

	/** OpenCode's ended event carries the authoritative final text. */
	blockEnd(kind: "text" | "thinking", ordinal: number, text: string | undefined): void {
		if (this.finished) return;
		const contentIndex = this.blocks.get(`${kind}:${ordinal}`);
		if (contentIndex === undefined) {
			if (!text) return;
			this.blockStart(kind, ordinal);
			return this.blockEnd(kind, ordinal, text);
		}
		const block = this.output.content[contentIndex];
		if (block?.type === "text") {
			if (typeof text === "string" && text.startsWith(block.text) && text.length > block.text.length) this.delta("text", ordinal, text.slice(block.text.length));
			this.stream.push({ type: "text_end", contentIndex, content: block.text, partial: this.output });
		} else if (block?.type === "thinking") {
			if (typeof text === "string" && text.startsWith(block.thinking) && text.length > block.thinking.length) this.delta("thinking", ordinal, text.slice(block.thinking.length));
			this.stream.push({ type: "thinking_end", contentIndex, content: block.thinking, partial: this.output });
		}
		this.blocks.delete(`${kind}:${ordinal}`);
	}

	addUsage(tokens: Tokens | undefined): void {
		if (!tokens) return;
		const usage = this.output.usage;
		usage.input += tokens.input ?? 0;
		usage.output += (tokens.output ?? 0) + (tokens.reasoning ?? 0);
		usage.cacheRead += tokens.cache?.read ?? 0;
		usage.cacheWrite += tokens.cache?.write ?? 0;
		usage.totalTokens = usage.input + usage.output + usage.cacheRead + usage.cacheWrite;
	}

	admit(calls: ToolCall[]): void {
		this.start();
		this.closeOpenBlocks();
		for (const call of calls) {
			const contentIndex = this.output.content.length;
			this.output.content.push(call);
			this.stream.push({ type: "toolcall_start", contentIndex, partial: this.output });
			this.stream.push({ type: "toolcall_end", contentIndex, toolCall: call, partial: this.output });
		}
		this.done("toolUse");
	}

	done(reason: StopReason): void {
		if (this.finished) return;
		this.start();
		this.closeOpenBlocks();
		this.finished = true;
		this.output.stopReason = reason;
		this.stream.push({ type: "done", reason: reason as "stop" | "length" | "toolUse", message: this.output });
		this.stream.end();
	}

	fail(message: string, reason: "aborted" | "error"): void {
		if (this.finished) return;
		this.finished = true;
		this.output.stopReason = reason;
		this.output.errorMessage = message;
		this.stream.push({ type: "error", reason, error: this.output });
		this.stream.end();
	}

	private closeOpenBlocks(): void {
		for (const key of [...this.blocks.keys()]) {
			const [kind, ordinal] = key.split(":") as ["text" | "thinking", string];
			this.blockEnd(kind, Number(ordinal), undefined);
		}
	}
}

type Waiter = { name: string; args: Record<string, unknown>; resolve: (result: McpResult) => void };
type Admitted = { call: ToolCall; result?: McpResult; delivered: boolean };

/** One OpenCode session plus its client-hosted tools, alive across the tool
 * calls of a single LearnHarness turn. The LearnHarness transcript stays
 * authoritative; a missing or incompatible run is rebuilt by replay. */
export class OpenCodeRun implements LiveProcess {
	toolCallIds: string[] = [];
	private readonly toolPrefix = `${OPENCODE_TOOL_NAMESPACE}_${randomBytes(4).toString("hex")}`;
	private readonly events = new AbortController();
	private ocSession: string | undefined;
	private tools: { close(): Promise<void> } | undefined;
	private readonly toolNames = new Map<string, string>();
	private intents: ToolCall[] = [];
	private admitted: Admitted[] = [];
	private waiters: Waiter[] = [];
	private pendingUsage: Tokens[] = [];
	private awaitingRetry = false;
	private stopped = false;
	/** Held calls are answered with an error only after the interrupt. */
	private released = false;
	private signal: AbortSignal | undefined;

	constructor(
		private readonly runtime: OpenCodeRuntime,
		private turn: OpenCodeTurn,
		readonly owner: symbol,
		readonly sessionId: string | undefined,
		private readonly configuration: unknown,
		private conversation: unknown[],
		private readonly assertDispatch: (() => void) | undefined,
	) {}

	async start(model: Model<Api>, context: TranscriptContext, variant: string | undefined, signal: AbortSignal | undefined): Promise<void> {
		this.setSignal(signal);
		const ref = parseOpenCodeModelId(model.id);
		if (!ref) throw new Error(OpenCodeError.ModelUnavailable);
		const input = toOpenCodeInput(context.messages, model.input.includes("image"));
		const directory = openCodeRuntimeDirectory();
		const tools: OpenCodeTool[] = input.tools.map((tool) => ({
			name: tool.name,
			description: tool.description,
			// TypeBox schemas carry symbols; the wire is plain JSON Schema.
			inputSchema: JSON.parse(JSON.stringify(tool.parameters)) as Record<string, unknown>,
			handler: (args) => this.handleToolCall(tool.name, args),
		}));
		this.dispatchCheck();
		if (tools.length > 0) this.tools = await this.runtime.connectTools(this.toolPrefix, directory, tools);
		if (this.stopped) return;
		this.dispatchCheck();
		this.ocSession = await this.runtime.createSession({
			directory,
			model: { providerID: ref.providerID, id: ref.id, ...(variant ? { variant } : {}) },
			title: "LearnHarness tutor (managed)",
			toolPrefix: this.toolPrefix,
		});
		liveSessions.add(this.ocSession);
		if (this.stopped) { await this.runtime.remove(this.ocSession).catch(() => {}); return; }
		if (input.systemPrompt) await this.runtime.putSystem(this.ocSession, OPENCODE_SYSTEM_ENTRY, input.systemPrompt);
		const events = await this.runtime.events(this.ocSession, this.events.signal);
		void this.pump(events);
		this.dispatchCheck();
		if (this.stopped) return;
		await this.runtime.prompt(this.ocSession, input.prompt, input.images);
	}

	canContinue(owner: symbol, sessionId: string | undefined, configuration: unknown, messages: Message[], results: ToolResultMessage[]): boolean {
		const conversation = conversationForReuse(messages);
		return !this.stopped && owner === this.owner && !!sessionId && sessionId === this.sessionId
			&& isDeepStrictEqual(configuration, this.configuration)
			&& isDeepStrictEqual(conversation.slice(0, this.conversation.length), this.conversation)
			&& conversation.length === this.conversation.length + results.length
			&& results.length === this.admitted.length
			&& this.admitted.every(({ call }) => results.some((result) => result.toolCallId === call.id && result.toolName === call.name));
	}

	continueTurn(turn: OpenCodeTurn, messages: Message[], results: ToolResultMessage[], signal: AbortSignal | undefined): void {
		removeLiveProcess(this);
		this.turn = turn;
		this.conversation = structuredClone(conversationForReuse(messages));
		for (const usage of this.pendingUsage.splice(0)) turn.addUsage(usage);
		this.setSignal(signal);
		if (this.stopped) return;
		try { this.dispatchCheck(); } catch { this.abort(); return; }
		for (const entry of this.admitted) {
			const result = results.find((candidate) => candidate.toolCallId === entry.call.id);
			if (result) entry.result = toMcpResult(result);
		}
		this.deliver();
	}

	kill(): void {
		if (this.stopped) return;
		this.stopped = true;
		removeLiveProcess(this);
		this.setSignal(undefined);
		const session = this.ocSession;
		void (async () => {
			// Interrupt before releasing held calls: an error result delivered
			// first lets the model write one more (billed, discarded) step.
			if (session) await this.runtime.interrupt(session).catch(() => {});
			this.released = true;
			for (const waiter of this.waiters.splice(0)) waiter.resolve({ content: [{ type: "text", text: "LearnHarness run closed" }], isError: true });
			if (session) {
				// Removal is refused while the execution is still unwinding.
				for (let attempt = 0; attempt < 5; attempt++) {
					if (await this.runtime.remove(session).then(() => true, () => false)) break;
					await new Promise((resolve) => setTimeout(resolve, 200 * (attempt + 1)));
				}
				liveSessions.delete(session);
			}
			this.events.abort();
			await this.tools?.close().catch(() => {});
		})();
	}

	private dispatchCheck(): void {
		this.assertDispatch?.();
	}

	private readonly abort = () => {
		this.turn.fail(ABORT_MESSAGE, "aborted");
		this.kill();
	};

	private setSignal(signal: AbortSignal | undefined): void {
		this.signal?.removeEventListener("abort", this.abort);
		this.signal = signal;
		signal?.addEventListener("abort", this.abort, { once: true });
		if (signal?.aborted) this.abort();
	}

	private fail(message: string): void {
		this.turn.fail(message, "error");
		this.kill();
	}

	/** MCP handlers carry no call ID: match the admitted call by name and
	 * arguments, in order. OpenCode may run calls in parallel or in sequence. */
	private handleToolCall(name: string, args: Record<string, unknown>): Promise<McpResult> {
		return new Promise((resolve) => {
			if (this.released) { resolve({ content: [{ type: "text", text: "LearnHarness run closed" }], isError: true }); return; }
			this.waiters.push({ name, args, resolve });
			this.deliver();
		});
	}

	private deliver(): void {
		for (const waiter of [...this.waiters]) {
			const ready = (exact: boolean) => this.admitted.find((entry) => !entry.delivered && entry.result && entry.call.name === waiter.name
				&& (!exact || isDeepStrictEqual(entry.call.arguments, waiter.args)));
			const entry = ready(true) ?? ready(false);
			if (!entry?.result) continue;
			entry.delivered = true;
			this.waiters.splice(this.waiters.indexOf(waiter), 1);
			waiter.resolve(entry.result);
		}
	}

	private admit(): void {
		if (this.intents.length === 0 || this.turn.finished) return;
		const calls = this.intents;
		this.intents = [];
		this.admitted = calls.map((call) => ({ call, delivered: false }));
		this.toolCallIds = calls.map((call) => call.id);
		this.turn.admit(calls);
		this.conversation.push(...structuredClone(conversationForReuse([this.turn.getMessage()])));
		// Without a session scope there is no safe continuation; the next call replays.
		if (this.sessionId) addLiveProcess(this);
		else this.kill();
	}

	private async pump(events: AsyncIterable<OpenCodeEvent>): Promise<void> {
		try {
			for await (const event of events) {
				if (this.stopped) return;
				this.handle(event);
			}
		} catch (error) {
			if (!this.stopped) this.fail(errorMessage(error));
		}
	}

	private handle(event: OpenCodeEvent): void {
		const data = (event.data ?? {}) as Record<string, unknown>;
		const ordinal = typeof data.ordinal === "number" ? data.ordinal : 0;
		switch (event.type) {
			case "session.step.started":
				if (this.turn.finished) {
					this.fail("OpenCode continued without waiting for LearnHarness tool results");
					return;
				}
				if (this.awaitingRetry) { this.turn.reset(); this.intents = []; this.awaitingRetry = false; }
				this.turn.start();
				return;
			case "session.reasoning.started": this.turn.blockStart("thinking", ordinal); return;
			case "session.reasoning.delta": this.turn.delta("thinking", ordinal, String(data.delta ?? "")); return;
			case "session.reasoning.ended": this.turn.blockEnd("thinking", ordinal, typeof data.text === "string" ? data.text : undefined); return;
			case "session.text.started": this.turn.blockStart("text", ordinal); return;
			case "session.text.delta": this.turn.delta("text", ordinal, String(data.delta ?? "")); return;
			case "session.text.ended": this.turn.blockEnd("text", ordinal, typeof data.text === "string" ? data.text : undefined); return;
			case "session.tool.input.started":
				if (typeof data.id === "string" && typeof data.name === "string") this.toolNames.set(data.id, data.name);
				return;
			case "session.tool.called": {
				const id = typeof data.id === "string" ? data.id : "";
				const name = this.toolNames.get(id) ?? "";
				if (!id || !name.startsWith(`${this.toolPrefix}_`)) {
					this.fail(`OpenCode attempted a tool LearnHarness did not provide (${name || "unknown"})`);
					return;
				}
				if (this.turn.finished) {
					// Every call of a batch must be announced before it closes.
					this.fail("OpenCode announced a tool call after its batch was admitted");
					return;
				}
				const args = (data.input && typeof data.input === "object" ? data.input : {}) as JsonObject;
				this.intents.push({ type: "toolCall", id, name: name.slice(this.toolPrefix.length + 1), arguments: args });
				return;
			}
			case "session.step.streamed":
				this.admit();
				return;
			case "session.step.ended": {
				const tokens = data.tokens as Tokens | undefined;
				if (this.turn.finished) this.pendingUsage.push(tokens ?? {});
				else this.turn.addUsage(tokens);
				const finish = typeof data.finish === "string" ? data.finish : "unknown";
				if (finish === "tool-calls") { this.admit(); return; }
				if (this.turn.finished) return;
				const reason = FINISH[finish];
				if (reason) { this.turn.done(reason); this.kill(); }
				else this.fail(finish === "content-filter" ? "The provider filtered the response" : NO_STOP_MESSAGE);
				return;
			}
			case "session.retry.scheduled":
				this.awaitingRetry = true;
				return;
			case "session.tool.failed":
				// A held call failed inside OpenCode (for example a timeout while the
				// learner was answering). The run cannot continue; the next request replays.
				// A result LearnHarness delivered with isError is an ordinary tool
				// error (OpenCode reports it as failed too): the run continues.
				if (this.admitted.some((entry) => entry.call.id === data.id && !(entry.delivered && entry.result?.isError))) {
					if (this.turn.finished) this.kill();
					else this.fail(errorMessage(data.error));
				}
				return;
			case "session.execution.failed":
				this.fail(errorMessage(data.error));
				return;
			case "session.execution.interrupted":
				if (!this.turn.finished) this.turn.fail(ABORT_MESSAGE, "aborted");
				this.kill();
				return;
			case "session.execution.succeeded":
				if (!this.turn.finished) this.turn.done(this.intents.length ? "toolUse" : "stop");
				this.kill();
				return;
		}
	}
}

function continueLiveRun(turn: OpenCodeTurn, owner: symbol, configuration: unknown, messages: Message[], options: OpenCodeStreamOptions | undefined): boolean {
	const assistantIndex = messages.findLastIndex((message) => message.role === "assistant");
	const assistant = messages[assistantIndex];
	if (assistant?.role !== "assistant") return false;
	const ids = assistant.content.flatMap((block) => block.type === "toolCall" ? [block.id] : []);
	const run = getLiveProcess(ids, owner, options?.sessionId);
	if (!(run instanceof OpenCodeRun)) return false;
	const trailing = messages.slice(assistantIndex + 1);
	const results = trailing.filter((message) => message.role === "toolResult");
	if (trailing.length !== results.length || !run.canContinue(owner, options?.sessionId, configuration, messages, results)) {
		run.kill();
		return false;
	}
	run.continueTurn(turn, messages, results, options?.signal);
	return true;
}

/** Thinking level → OpenCode variant, from the catalog's level map. */
export function variantFor(model: Model<Api>, level: string | undefined): string | undefined {
	if (!level) return model.thinkingLevelMap?.off ?? undefined;
	const mapped = model.thinkingLevelMap?.[level as keyof NonNullable<Model<Api>["thinkingLevelMap"]>];
	return typeof mapped === "string" ? mapped : undefined;
}

export function createOpenCodeStreamFunction(runtime: OpenCodeRuntime = serviceRuntime, allowed: () => boolean = openCodeRuntimeAllowed): StreamFunction<Api, OpenCodeStreamOptions> {
	const owner = Symbol("opencode stream owner");
	return (model, context, options) => {
		const stream = createAssistantMessageEventStream();
		const turn = new OpenCodeTurn(stream, model);
		if (!allowed()) { turn.fail(OpenCodeError.Disabled, "error"); return stream; }
		const variant = variantFor(model, options?.reasoning);
		const configuration = configurationForReuse(model, context, variant ?? "default");
		if (continueLiveRun(turn, owner, configuration, context.messages, options)) return stream;

		const run = new OpenCodeRun(runtime, turn, owner, options?.sessionId, configuration, structuredClone(conversationForReuse(context.messages)), options?.assertDispatch);
		run.start(model, context, variant, options?.signal).catch((error: unknown) => {
			const aborted = options?.signal?.aborted || (error instanceof Error && error.name === "AbortError");
			if (!aborted) console.error("OpenCode turn failed:", error instanceof Error ? error.message : error);
			turn.fail(aborted ? ABORT_MESSAGE : error instanceof OpenCodeServiceError ? OpenCodeError.ServiceNotFound : errorMessage(error), aborted ? "aborted" : "error");
			run.kill();
		});
		return stream;
	};
}

export const streamOpenCode = createOpenCodeStreamFunction();

/** Removes tutor sessions left behind by earlier LearnHarness processes
 * (a run waiting on the learner when the server stopped). Sessions of runs
 * in this process are kept. Returns how many were removed. */
export async function removeLeftoverOpenCodeSessions(runtime: OpenCodeRuntime = serviceRuntime): Promise<number> {
	let removed = 0;
	for (const session of await runtime.listManagedSessions(openCodeRuntimeDirectory())) {
		if (liveSessions.has(session)) continue;
		await runtime.interrupt(session).catch(() => {});
		if (await runtime.remove(session).then(() => true, () => false)) removed++;
	}
	return removed;
}
