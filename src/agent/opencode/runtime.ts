import { mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { OpenCode, type OpenCodeClient } from "@opencode/client";
import { connectClientMcp, type ClientMcpTool } from "@opencode/client/mcp";
import { Service } from "@opencode/client/service";

import { OPENCODE_AGENT_ID } from "./constants.ts";

/** The subset of an OpenCode `Model.Info` that LearnHarness reads. Routing
 * headers and provider settings in the catalog are deliberately not kept. */
export interface OpenCodeModelInfo {
	id: string;
	providerID: string;
	name?: string;
	type?: string;
	enabled?: boolean;
	status?: string;
	capabilities?: { tools?: boolean; input?: readonly string[] };
	variants?: readonly { id: string }[];
	cost?: readonly { input?: number; output?: number; cache?: { read?: number; write?: number } }[];
	limit?: { context?: number; input?: number; output?: number };
}

export interface OpenCodeEvent {
	type: string;
	data?: Record<string, unknown> & { sessionID?: string };
}

export interface OpenCodeSessionInput {
	directory: string;
	model: { providerID: string; id: string; variant?: string };
	title: string;
	/** Tool-name prefix this session may call, for example `learnharness_ab12cd34`. */
	toolPrefix: string;
}

export type OpenCodeTool = ClientMcpTool;

/** Everything the stream adapter needs from OpenCode. Production uses the
 * user's authenticated background service; tests inject a fake. */
export interface OpenCodeRuntime {
	createSession(input: OpenCodeSessionInput): Promise<string>;
	putSystem(sessionID: string, key: string, text: string): Promise<void>;
	/** Images travel inline as data URIs; nothing is written to disk. */
	prompt(sessionID: string, text: string, images?: readonly OpenCodeImage[]): Promise<void>;
	interrupt(sessionID: string): Promise<void>;
	remove(sessionID: string): Promise<void>;
	/** Live events for one session. Subscription is established before this resolves. */
	events(sessionID: string, signal: AbortSignal): Promise<AsyncIterable<OpenCodeEvent>>;
	connectTools(name: string, directory: string, tools: readonly OpenCodeTool[]): Promise<{ close(): Promise<void> }>;
	listModels(directory: string): Promise<OpenCodeModelInfo[]>;
	version(): Promise<string | null>;
	/** Tutor sessions LearnHarness created in `directory`, live or left behind. */
	listManagedSessions(directory: string): Promise<string[]>;
}

export type OpenCodeImage = { data: string; mimeType: string };

/** Session metadata marking a session as created by LearnHarness. */
export const OPENCODE_MANAGED_METADATA = { learnharness: "tutor" } as const;

/** A directory outside every repository, so OpenCode loads no project
 * AGENTS.md, skills, or MCP servers into tutor sessions. Repository access
 * goes through LearnHarness's own guarded file tools instead. */
export function openCodeRuntimeDirectory(): string {
	const directory = join(/* turbopackIgnore: true */ tmpdir(), "learnharness-opencode-runtime");
	mkdirSync(/* turbopackIgnore: true */ directory, { recursive: true, mode: 0o700 });
	return directory;
}

const TOOL_READY_TIMEOUT_MS = 10_000;

interface Connection { url: string; headers: Record<string, string>; client: OpenCodeClient }

/** One live connection per process. The service's local access credential is
 * read through OpenCode's own client API and held in memory only; provider
 * credentials never leave OpenCode. */
let connection: Promise<Connection | null> | undefined;

async function connect(): Promise<Connection | null> {
	const endpoint = await Service.discover();
	if (!endpoint) return null;
	const headers = Service.headers(endpoint) as Record<string, string>;
	return { url: endpoint.url, headers, client: OpenCode.make({ baseUrl: endpoint.url, headers }) };
}

async function current(): Promise<Connection> {
	connection ??= connect().catch(() => null);
	const value = await connection;
	if (!value) {
		connection = undefined;
		throw new OpenCodeServiceError();
	}
	return value;
}

export class OpenCodeServiceError extends Error {
	constructor() { super("OpenCode background service not found"); }
}

/** Forget the cached endpoint, for example after the service restarted. */
export function resetOpenCodeConnection(): void {
	connection = undefined;
}

/** Bridge the shared live event source into a buffered per-session queue:
 * the client waits for every subscriber to accept each event. */
export async function sessionEvents(source: AsyncIterable<OpenCodeEvent>, sessionID: string, signal: AbortSignal): Promise<AsyncIterable<OpenCodeEvent>> {
	const queue: OpenCodeEvent[] = [];
	let wake: (() => void) | undefined;
	let ended = false;
	let failure: unknown;
	let ready!: () => void;
	const connected = new Promise<void>((resolve) => { ready = resolve; });
	void (async () => {
		try {
			for await (const event of source) {
				// The client opens its connection on first consumption and then
				// announces it; only after that can no session event be missed.
				if (event.type === "server.connected") { ready(); continue; }
				if (event.data?.sessionID !== sessionID) continue;
				queue.push(event);
				wake?.();
			}
		} catch (error) {
			if (!signal.aborted) failure = error;
		} finally {
			ended = true;
			ready();
			wake?.();
		}
	})();
	await connected;
	if (failure) throw failure;
	return {
		async *[Symbol.asyncIterator]() {
			while (true) {
				if (queue.length > 0) { yield queue.shift()!; continue; }
				if (ended) { if (failure) throw failure; return; }
				await new Promise<void>((resolve) => { wake = resolve; });
				wake = undefined;
			}
		},
	};
}

export const serviceRuntime: OpenCodeRuntime = {
	async createSession({ directory, model, title, toolPrefix }) {
		const { client } = await current();
		const session = await client.session.create({
			location: { directory },
			agent: OPENCODE_AGENT_ID,
			model,
			title,
			metadata: OPENCODE_MANAGED_METADATA,
			// Evaluated after the hidden agent's rules: only this run's tools.
			permissions: [
				{ action: "*", resource: "*", effect: "deny" },
				{ action: `${toolPrefix}_*`, resource: "*", effect: "allow" },
			],
		});
		return session.id;
	},
	async putSystem(sessionID, key, text) {
		const { client } = await current();
		await client.session.instructions.entry.put({ sessionID, key, value: text });
	},
	async prompt(sessionID, text, images = []) {
		const { client } = await current();
		const files = images.map((image, index) => ({
			uri: `data:${image.mimeType};base64,${image.data}`,
			source: { type: "inline" as const },
			name: `image-${index + 1}.${image.mimeType.split("/")[1] ?? "bin"}`,
		}));
		await client.session.prompt({ sessionID, text, ...(files.length ? { files } : {}) });
	},
	async listManagedSessions(directory) {
		const { client } = await current();
		const ids: string[] = [];
		let cursor: string | undefined;
		do {
			const page = await client.session.list({ directory, limit: 100, ...(cursor ? { cursor } : {}) });
			for (const session of page.data) {
				if (session.location.directory === directory && session.agent === OPENCODE_AGENT_ID
					&& session.metadata?.learnharness === OPENCODE_MANAGED_METADATA.learnharness) ids.push(session.id);
			}
			cursor = page.cursor.next ?? undefined;
		} while (cursor);
		return ids;
	},
	async interrupt(sessionID) {
		const { client } = await current();
		await client.session.interrupt({ sessionID, resume: false });
	},
	async remove(sessionID) {
		const { client } = await current();
		await client.session.remove({ sessionID });
	},
	async events(sessionID, signal) {
		const { client } = await current();
		const source = client.event.subscribe({ signal }) as unknown as AsyncIterable<OpenCodeEvent>;
		return sessionEvents(source, sessionID, signal);
	},
	async connectTools(name, directory, tools) {
		const { url, headers } = await current();
		// The socket opens asynchronously, and client-hosted servers are not in
		// the MCP list. OpenCode is the MCP client here: its `tools/list` request
		// is the point after which a prompt sees LearnHarness's tools.
		let listed!: () => void;
		const ready = new Promise<void>((resolve) => { listed = resolve; });
		class ObservedSocket extends WebSocket {
			constructor(address: string | URL, options?: unknown) {
				super(address, options as never);
				this.addEventListener("message", (event) => {
					if (typeof event.data === "string" && event.data.includes("\"tools/list\"")) setTimeout(listed, 50);
				});
			}
		}
		const mcp = connectClientMcp({ url, name, directory, headers, tools, WebSocket: ObservedSocket as typeof WebSocket });
		const timeout = new Promise<"timeout">((resolve) => setTimeout(() => resolve("timeout"), TOOL_READY_TIMEOUT_MS).unref());
		if (await Promise.race([ready, timeout]) === "timeout") {
			await mcp.close();
			throw new Error("OpenCode did not register LearnHarness's tools in time.");
		}
		return mcp;
	},
	async listModels(directory) {
		const { client } = await current();
		// A location's first read can precede provider resolution and return an
		// empty catalog; an empty list is retried briefly before it is believed.
		for (let attempt = 0; ; attempt++) {
			const result = await client.model.list({ location: { directory }, types: ["chat"] });
			if (result.data.length > 0 || attempt >= 5) return result.data as unknown as OpenCodeModelInfo[];
			await new Promise((resolve) => setTimeout(resolve, 300 * (attempt + 1)));
		}
	},
	async version() {
		const { client } = await current();
		return (await client.server.info()).version ?? null;
	},
};

/** The title of an OpenCode session, for display only; undefined when the
 *  service, the session, or the answer within `timeoutMs` is unavailable. */
export async function openCodeSessionTitle(sessionID: string, timeoutMs = 2_000): Promise<string | undefined> {
	const lookup = (async () => {
		const { client } = await current();
		const session = await client.session.get({ sessionID });
		return typeof session.title === "string" && session.title.trim() ? session.title.trim() : undefined;
	})().catch(() => undefined);
	const timeout = new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), timeoutMs).unref());
	return Promise.race([lookup, timeout]);
}
