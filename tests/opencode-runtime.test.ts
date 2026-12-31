// OpenCode runtime provider: catalog projection, stream mapping, held tool
// calls, replay, cancellation. A fake runtime stands in for the service.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import type { Api, AssistantMessage, AssistantMessageEvent, AssistantMessageEventStream, Message, Model, Tool, ToolResultMessage } from "@earendil-works/pi-ai";
import { getSupportedThinkingLevels } from "@earendil-works/pi-ai";
import { normalizeContext } from "@earendil-works/pi-ai/utils/transcript";

import { modelFromOpenCode, modelsFromOpenCode, parseOpenCodeModelId } from "../src/agent/opencode/catalog.ts";
import { OPENCODE_SYSTEM_ENTRY, OpenCodeError } from "../src/agent/opencode/constants.ts";
import type { OpenCodeEvent, OpenCodeImage, OpenCodeModelInfo, OpenCodeRuntime, OpenCodeSessionInput, OpenCodeTool } from "../src/agent/opencode/runtime.ts";
import { sessionEvents } from "../src/agent/opencode/runtime.ts";
import { createOpenCodeStreamFunction, removeLeftoverOpenCodeSessions, variantFor } from "../src/agent/opencode/stream.ts";
import { openCodeSessionsCleanupResponse } from "../src/server/opencode.ts";
import { toOpenCodeInput } from "../src/agent/opencode/transcript.ts";
import { ensureOpenCodeAgentFile, OPENCODE_AGENT_FILE_CONTENT } from "../src/server/opencode-config.ts";

const INFO: OpenCodeModelInfo = {
	id: "deepseek-v4.1-flash", providerID: "opencode-go", name: "DeepSeek V4.1 Flash", type: "chat", enabled: true, status: "active",
	capabilities: { tools: true, input: ["text", "image"] },
	variants: [{ id: "low" }, { id: "high" }, { id: "max" }],
	limit: { context: 1_000_000, output: 384_000 },
};
const MODEL = modelFromOpenCode(INFO);
const PROBE: Tool = { name: "probe", description: "Ask the learner", parameters: { type: "object", properties: { question: { type: "string" } } } };
const HI: Message = { role: "user", content: "Teach me QualType", timestamp: 0 };
const SESSION = "chat-1";

class FakeRuntime implements OpenCodeRuntime {
	sessions: OpenCodeSessionInput[] = [];
	system: { key: string; text: string }[] = [];
	prompts: string[] = [];
	interrupted: string[] = [];
	removed: string[] = [];
	tools = new Map<string, OpenCodeTool>();
	toolServer = "";
	private queue: OpenCodeEvent[] = [];
	private wake: (() => void) | undefined;
	private ended = false;

	async createSession(input: OpenCodeSessionInput) { this.sessions.push(input); return `ses_${this.sessions.length}`; }
	async putSystem(_session: string, key: string, text: string) { this.system.push({ key, text }); }
	images: OpenCodeImage[][] = [];
	async prompt(_session: string, text: string, images: readonly OpenCodeImage[] = []) { this.prompts.push(text); this.images.push([...images]); }
	order: string[] = [];
	async interrupt(session: string) { this.interrupted.push(session); this.order.push("interrupt"); }
	// Only the session this fake created owns the event stream.
	async remove(session: string) { this.removed.push(session); if (/^ses_\d+$/.test(session)) this.end(); }
	async connectTools(name: string, _directory: string, tools: readonly OpenCodeTool[]) {
		this.toolServer = name;
		for (const tool of tools) this.tools.set(tool.name, tool);
		return { close: async () => {} };
	}
	async listModels() { return [INFO]; }
	async version() { return "2.7.0"; }
	managed: string[] = [];
	async listManagedSessions() { return [...this.managed, ...this.sessions.map((_, index) => `ses_${index + 1}`)]; }
	async events(_session: string, signal: AbortSignal): Promise<AsyncIterable<OpenCodeEvent>> {
		signal.addEventListener("abort", () => this.end());
		const self = this;
		return { async *[Symbol.asyncIterator]() {
			while (true) {
				if (self.queue.length) { yield self.queue.shift()!; continue; }
				if (self.ended) return;
				await new Promise<void>((resolve) => { self.wake = resolve; });
			}
		} };
	}
	emit(type: string, data: Record<string, unknown> = {}) {
		this.queue.push({ type, data: { sessionID: "ses_1", ...data } });
		this.wake?.();
	}
	end() { this.ended = true; this.wake?.(); }
	/** Simulates OpenCode calling a held client-MCP tool. */
	call(name: string, args: Record<string, unknown>) {
		return this.tools.get(name)!.handler(args, { sessionID: "ses_1" });
	}
}

async function collect(stream: AssistantMessageEventStream): Promise<AssistantMessageEvent[]> {
	const events: AssistantMessageEvent[] = [];
	for await (const event of stream) events.push(event);
	return events;
}

function final(events: AssistantMessageEvent[]): AssistantMessage {
	const last = events.at(-1)!;
	return last.type === "done" ? last.message : (last as Extract<AssistantMessageEvent, { type: "error" }>).error;
}

async function until(check: () => boolean) {
	for (let i = 0; i < 200 && !check(); i++) await sleep(5);
	assert.ok(check(), "condition not reached");
}

test("catalog keeps tool-capable chat models and maps variants onto thinking levels", () => {
	const models = modelsFromOpenCode([INFO, { ...INFO, id: "no-tools", capabilities: { tools: false } }, { ...INFO, id: "embed", type: "embedding" }, INFO]);
	assert.deepEqual(models.map((model) => model.id), ["opencode-go/deepseek-v4.1-flash"]);
	assert.equal(MODEL.provider, "opencode-runtime");
	assert.deepEqual(MODEL.input, ["text", "image"]);
	assert.deepEqual(getSupportedThinkingLevels(MODEL), ["low", "high", "max"]);
	assert.equal(variantFor(MODEL, "high"), "high");
	assert.equal(variantFor(MODEL, undefined), undefined);
	const plain = modelFromOpenCode({ ...INFO, variants: [], capabilities: { tools: true, input: ["text"] } });
	assert.deepEqual(getSupportedThinkingLevels(plain), ["off"]);
	assert.deepEqual(plain.input, ["text"]);
	assert.deepEqual(parseOpenCodeModelId("opencode/deepseek-v4.1-flash-free"), { providerID: "opencode", id: "deepseek-v4.1-flash-free" });
	assert.equal(parseOpenCodeModelId("bare"), undefined);
});

test("a text reply streams text and reasoning, sends the system prompt as an instruction entry, and retires the session", async () => {
	const runtime = new FakeRuntime();
	const stream = createOpenCodeStreamFunction(runtime, () => true)(MODEL, normalizeContext({ systemPrompt: "You are a tutor.", messages: [HI], tools: [PROBE] }), { sessionId: SESSION, reasoning: "high" });
	await until(() => runtime.prompts.length === 1);
	assert.deepEqual(runtime.system, [{ key: OPENCODE_SYSTEM_ENTRY, text: "You are a tutor." }]);
	assert.equal(runtime.prompts[0], "Teach me QualType");
	assert.deepEqual(runtime.sessions[0]!.model, { providerID: "opencode-go", id: "deepseek-v4.1-flash", variant: "high" });
	assert.match(runtime.sessions[0]!.toolPrefix, /^learnharness_[0-9a-f]{8}$/);
	runtime.emit("session.step.started");
	runtime.emit("session.reasoning.started", { ordinal: 0 });
	runtime.emit("session.reasoning.delta", { ordinal: 0, delta: "Think" });
	runtime.emit("session.reasoning.ended", { ordinal: 0, text: "Thinking" });
	runtime.emit("session.text.started", { ordinal: 0 });
	runtime.emit("session.text.delta", { ordinal: 0, delta: "QualType " });
	runtime.emit("session.text.ended", { ordinal: 0, text: "QualType wraps a Type*." });
	runtime.emit("session.step.ended", { finish: "stop", tokens: { input: 10, output: 5, reasoning: 2, cache: { read: 3, write: 0 } } });
	const events = await collect(stream);
	const message = final(events);
	assert.equal(message.stopReason, "stop");
	assert.deepEqual(message.content, [{ type: "thinking", thinking: "Thinking" }, { type: "text", text: "QualType wraps a Type*." }]);
	assert.deepEqual([message.usage.input, message.usage.output, message.usage.cacheRead, message.usage.totalTokens], [10, 7, 3, 20]);
	await until(() => runtime.removed.includes("ses_1"));
});

test("held tool calls become Pi tool calls, and the continuation resolves them with Pi's results", async () => {
	const runtime = new FakeRuntime();
	const fn = createOpenCodeStreamFunction(runtime, () => true);
	const context = normalizeContext({ systemPrompt: "You are a tutor.", messages: [HI], tools: [PROBE] });
	const first = fn(MODEL, context, { sessionId: SESSION });
	await until(() => runtime.prompts.length === 1);
	const prefix = runtime.toolServer;
	runtime.emit("session.step.started");
	runtime.emit("session.tool.input.started", { id: "call_1", name: `${prefix}_probe` });
	runtime.emit("session.tool.called", { id: "call_1", input: { question: "What is in the low bits?" } });
	const held = runtime.call("probe", { question: "What is in the low bits?" });
	runtime.emit("session.step.streamed");
	const firstMessage = final(await collect(first));
	assert.equal(firstMessage.stopReason, "toolUse");
	assert.deepEqual(firstMessage.content, [{ type: "toolCall", id: "call_1", name: "probe", arguments: { question: "What is in the low bits?" } }]);
	assert.deepEqual(runtime.removed, [], "a parked run stays alive for the learner's answer");

	const result: ToolResultMessage = { role: "toolResult", toolCallId: "call_1", toolName: "probe", content: [{ type: "text", text: "cv-qualifiers" }], isError: false, timestamp: 1 };
	const second = fn(MODEL, normalizeContext({ systemPrompt: "You are a tutor.", messages: [HI, firstMessage, result], tools: [PROBE] }), { sessionId: SESSION });
	assert.deepEqual(await held, { content: [{ type: "text", text: "cv-qualifiers" }], isError: false });
	assert.equal(runtime.sessions.length, 1, "the same OpenCode session continues");
	runtime.emit("session.step.ended", { finish: "tool-calls", tokens: { input: 4, output: 1 } });
	runtime.emit("session.step.started");
	runtime.emit("session.text.started", { ordinal: 0 });
	runtime.emit("session.text.ended", { ordinal: 0, text: "Right: Const, Volatile and Restrict." });
	runtime.emit("session.step.ended", { finish: "stop", tokens: { input: 6, output: 2 } });
	const message = final(await collect(second));
	assert.equal(message.stopReason, "stop");
	assert.deepEqual(message.content, [{ type: "text", text: "Right: Const, Volatile and Restrict." }]);
	assert.equal(message.usage.input, 10, "the tool step's late usage is counted on the continuation");
});

test("a tool error LearnHarness returned is an ordinary result, though OpenCode reports the call as failed", async () => {
	const runtime = new FakeRuntime();
	const fn = createOpenCodeStreamFunction(runtime, () => true);
	const first = fn(MODEL, normalizeContext({ systemPrompt: "You are a tutor.", messages: [HI], tools: [PROBE] }), { sessionId: SESSION });
	await until(() => runtime.prompts.length === 1);
	runtime.emit("session.step.started");
	runtime.emit("session.tool.input.started", { id: "call_1", name: `${runtime.toolServer}_probe` });
	runtime.emit("session.tool.called", { id: "call_1", input: { question: "q" } });
	const held = runtime.call("probe", { question: "q" });
	runtime.emit("session.step.streamed");
	const firstMessage = final(await collect(first));
	const result: ToolResultMessage = { role: "toolResult", toolCallId: "call_1", toolName: "probe", content: [{ type: "text", text: "Path not found: /x" }], isError: true, timestamp: 1 };
	const second = fn(MODEL, normalizeContext({ systemPrompt: "You are a tutor.", messages: [HI, firstMessage, result], tools: [PROBE] }), { sessionId: SESSION });
	assert.deepEqual(await held, { content: [{ type: "text", text: "Path not found: /x" }], isError: true });
	runtime.emit("session.tool.failed", { id: "call_1", error: { message: "Path not found: /x" } });
	runtime.emit("session.step.ended", { finish: "tool-calls", tokens: {} });
	runtime.emit("session.step.started");
	runtime.emit("session.text.started", { ordinal: 0 });
	runtime.emit("session.text.ended", { ordinal: 0, text: "That folder is not in your checkout." });
	runtime.emit("session.step.ended", { finish: "stop", tokens: {} });
	const message = final(await collect(second));
	assert.equal(message.stopReason, "stop");
	assert.deepEqual(message.content, [{ type: "text", text: "That folder is not in your checkout." }]);
});

test("an incompatible continuation starts a fresh session with a labelled replay", async () => {
	const runtime = new FakeRuntime();
	const fn = createOpenCodeStreamFunction(runtime, () => true);
	const assistant: AssistantMessage = { role: "assistant", content: [{ type: "toolCall", id: "old", name: "probe", arguments: { question: "q" } }], api: MODEL.api, provider: MODEL.provider, model: MODEL.id,
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: "toolUse", timestamp: 1 };
	const result: ToolResultMessage = { role: "toolResult", toolCallId: "old", toolName: "probe", content: [{ type: "text", text: "answer" }], isError: false, timestamp: 2 };
	const stream = fn(MODEL, normalizeContext({ systemPrompt: "p", messages: [HI, assistant, result], tools: [PROBE] }), { sessionId: SESSION });
	await until(() => runtime.prompts.length === 1);
	assert.match(runtime.prompts[0]!, /replies\.\n\n\[user\]\nTeach me QualType/);
	assert.match(runtime.prompts[0]!, /\[tool call probe\] \{"question":"q"\}/);
	assert.match(runtime.prompts[0]!, /\[tool result probe\]\nanswer/);
	runtime.emit("session.execution.failed", { error: { type: "provider.free-limit", message: "Free usage limit reached." } });
	const message = final(await collect(stream));
	assert.equal(message.stopReason, "error");
	assert.equal(message.errorMessage, "OpenCode: Free usage limit reached.");
});

test("a native OpenCode tool call is refused, and abort interrupts and removes the session", async () => {
	const runtime = new FakeRuntime();
	const fn = createOpenCodeStreamFunction(runtime, () => true);
	const refused = fn(MODEL, normalizeContext({ messages: [HI], tools: [PROBE] }), { sessionId: SESSION });
	await until(() => runtime.prompts.length === 1);
	runtime.emit("session.step.started");
	runtime.emit("session.tool.input.started", { id: "c", name: "shell" });
	runtime.emit("session.tool.called", { id: "c", input: { command: "ls" } });
	const message = final(await collect(refused));
	assert.equal(message.stopReason, "error");
	assert.match(message.errorMessage!, /did not provide \(shell\)/);

	const runtime2 = new FakeRuntime();
	const controller = new AbortController();
	const aborted = createOpenCodeStreamFunction(runtime2, () => true)(MODEL, normalizeContext({ messages: [HI], tools: [PROBE] }), { sessionId: SESSION, signal: controller.signal });
	await until(() => runtime2.prompts.length === 1);
	controller.abort();
	assert.equal(final(await collect(aborted)).stopReason, "aborted");
	await until(() => runtime2.removed.includes("ses_1"));
	assert.deepEqual(runtime2.interrupted, ["ses_1"]);
});

test("a disabled provider refuses before touching OpenCode", async () => {
	const runtime = new FakeRuntime();
	const message = final(await collect(createOpenCodeStreamFunction(runtime, () => false)(MODEL, normalizeContext({ messages: [HI] }), {})));
	assert.equal(message.errorMessage, OpenCodeError.Disabled);
	assert.equal(runtime.sessions.length, 0);
});

test("a single user message is sent verbatim; history replays images as placeholders", () => {
	assert.equal(toOpenCodeInput([HI]).prompt, "Teach me QualType");
	const withImage: Message = { role: "user", content: [{ type: "text", text: "look" }, { type: "image", data: "AA==", mimeType: "image/png" }], timestamp: 0 };
	const reply: Message = { role: "assistant", content: [{ type: "text", text: "ok" }], api: "x", provider: "y", model: "z",
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: "stop", timestamp: 0 } as Message;
	const replay = toOpenCodeInput([withImage, reply, HI]).prompt;
	assert.match(replay, /\[user\]\nlook\n\[image omitted from replayed history\]/);
	assert.match(replay, /\[assistant\]\nok/);
});

test("session events wait for the live connection and keep only this session's events", async () => {
	async function* source(): AsyncIterable<OpenCodeEvent> {
		yield { type: "server.connected" };
		yield { type: "session.text.delta", data: { sessionID: "other" } };
		yield { type: "session.text.delta", data: { sessionID: "mine", delta: "a" } };
	}
	const seen: string[] = [];
	for await (const event of await sessionEvents(source(), "mine", new AbortController().signal)) seen.push(String(event.data?.delta));
	assert.deepEqual(seen, ["a"]);
});

test("the agent file is installed once and never overwritten", () => {
	const dir = mkdtempSync(join(tmpdir(), "lh-opencode-agent-"));
	try {
		const file = join(dir, "agents", "learnharness.md");
		assert.equal(ensureOpenCodeAgentFile(file), true);
		assert.equal(readFileSync(file, "utf8"), OPENCODE_AGENT_FILE_CONTENT);
		writeFileSync(file, "edited by the user");
		assert.equal(ensureOpenCodeAgentFile(file), false);
		assert.equal(readFileSync(file, "utf8"), "edited by the user");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

// Guard the Model shape the rest of the app depends on.
test("OpenCode models are unpriced placeholders with catalog limits", () => {
	const model: Model<Api> = MODEL;
	assert.deepEqual(model.cost, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
	assert.equal(model.contextWindow, 1_000_000);
	assert.equal(model.maxTokens, 384_000);
});

test("closing a parked run interrupts OpenCode before releasing its held calls", async () => {
	const runtime = new FakeRuntime();
	const controller = new AbortController();
	const fn = createOpenCodeStreamFunction(runtime, () => true);
	const first = fn(MODEL, normalizeContext({ messages: [HI], tools: [PROBE] }), { sessionId: SESSION, signal: controller.signal });
	await until(() => runtime.prompts.length === 1);
	runtime.emit("session.step.started");
	runtime.emit("session.tool.input.started", { id: "call_1", name: `${runtime.toolServer}_probe` });
	runtime.emit("session.tool.called", { id: "call_1", input: { question: "q" } });
	const held = Promise.resolve(runtime.call("probe", { question: "q" })).then((result) => { runtime.order.push("released"); return result; });
	runtime.emit("session.step.streamed");
	assert.equal(final(await collect(first)).stopReason, "toolUse");
	controller.abort();
	// A continuation that does not match the parked run closes it.
	const other = fn(MODEL, normalizeContext({ messages: [{ ...HI, content: "something else" }], tools: [PROBE] }), { sessionId: SESSION });
	assert.equal((await held).isError, true);
	assert.deepEqual(runtime.order.slice(0, 2), ["interrupt", "released"]);
	await until(() => runtime.removed.includes("ses_1"));
	runtime.end();
	void collect(other);
});

test("cleanup removes leftover tutor sessions but keeps the ones a live run owns", async () => {
	const runtime = new FakeRuntime();
	const stream = createOpenCodeStreamFunction(runtime, () => true)(MODEL, normalizeContext({ messages: [HI], tools: [PROBE] }), { sessionId: SESSION });
	await until(() => runtime.prompts.length === 1);
	runtime.managed = ["ses_left_a", "ses_left_b"];
	assert.equal(await removeLeftoverOpenCodeSessions(runtime), 2);
	assert.deepEqual(runtime.removed, ["ses_left_a", "ses_left_b"]);
	assert.deepEqual(runtime.interrupted, ["ses_left_a", "ses_left_b"]);
	runtime.emit("session.execution.succeeded");
	await collect(stream);
});

test("the cleanup endpoint requires a same-origin DELETE with the intent header, and OpenCode enabled", async () => {
	const url = "http://localhost:3000/api/opencode/sessions";
	const ok = { method: "DELETE", headers: { "x-learnharness-opencode": "1", origin: "http://localhost:3000", host: "localhost:3000" } };
	const call = (init: RequestInit, enabled = true) => openCodeSessionsCleanupResponse(new Request(url, init), async () => 3, () => enabled);
	const accepted = await call(ok);
	assert.equal(accepted.status, 200);
	assert.deepEqual(await accepted.json(), { removed: 3 });
	assert.equal((await call({ ...ok, method: "POST" })).status, 403);
	assert.equal((await call({ method: "DELETE", headers: { origin: "http://localhost:3000", host: "localhost:3000" } })).status, 403);
	assert.equal((await call({ method: "DELETE", headers: { ...ok.headers, origin: "http://evil.example" } })).status, 403);
	assert.equal((await call(ok, false)).status, 403);
	const down = await openCodeSessionsCleanupResponse(new Request(url, ok), async () => { throw new Error("no service"); }, () => true);
	assert.equal(down.status, 503);
});

test("the latest user message's images are attached for vision models; older ones stay placeholders", async () => {
	const old: Message = { role: "user", content: [{ type: "text", text: "first" }, { type: "image", data: "T0xE", mimeType: "image/png" }], timestamp: 0 };
	const reply: Message = { role: "assistant", content: [{ type: "text", text: "seen" }], api: "x", provider: "y", model: "z",
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: "stop", timestamp: 0 } as Message;
	const latest: Message = { role: "user", content: [{ type: "text", text: "and this?" }, { type: "image", data: "TkVX", mimeType: "image/jpeg" }], timestamp: 1 };
	const vision = toOpenCodeInput([old, reply, latest], true);
	assert.deepEqual(vision.images, [{ data: "TkVX", mimeType: "image/jpeg" }]);
	assert.match(vision.prompt, /\[user\]\nfirst\n\[image omitted from replayed history\]/);
	assert.match(vision.prompt, /\[user\]\nand this\?\n\[image attached to this prompt\]/);
	const textOnly = toOpenCodeInput([old, reply, latest], false);
	assert.deepEqual(textOnly.images, []);
	assert.doesNotMatch(textOnly.prompt, /attached/);
	assert.deepEqual(toOpenCodeInput([old], true).images, [{ data: "T0xE", mimeType: "image/png" }]);

	const runtime = new FakeRuntime();
	const stream = createOpenCodeStreamFunction(runtime, () => true)(MODEL, normalizeContext({ messages: [latest] }), { sessionId: SESSION });
	await until(() => runtime.prompts.length === 1);
	assert.deepEqual(runtime.images[0], [{ data: "TkVX", mimeType: "image/jpeg" }]);
	runtime.emit("session.execution.succeeded");
	await collect(stream);
	const plain = modelFromOpenCode({ ...INFO, capabilities: { tools: true, input: ["text"] } });
	const runtime2 = new FakeRuntime();
	const stream2 = createOpenCodeStreamFunction(runtime2, () => true)(plain, normalizeContext({ messages: [latest] }), { sessionId: SESSION });
	await until(() => runtime2.prompts.length === 1);
	assert.deepEqual(runtime2.images[0], [], "a text-only model never receives images");
	runtime2.emit("session.execution.succeeded");
	await collect(stream2);
});
