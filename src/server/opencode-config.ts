import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { modelsFromOpenCode, openCodeModels, setOpenCodeModels, setOpenCodeRuntimeAdmission } from "../agent/opencode/catalog.ts";
import { OPENCODE_AGENT_ID, OPENCODE_SYSTEM_ENTRY, OPENCODE_TOOL_NAMESPACE } from "../agent/opencode/constants.ts";
import { openCodeRuntimeDirectory, resetOpenCodeConnection, serviceRuntime, type OpenCodeRuntime } from "../agent/opencode/runtime.ts";
import type { OpenCodeStatus } from "../core/contracts/opencode.ts";
import { settingsStore } from "../store/settings.ts";

/** Fresh admission state, not a process-wide cache. */
export function openCodeEnabled(): boolean {
	return settingsStore.readSettings()?.opencode?.enabled === true;
}

/** Opt-in plus a discovered catalog; not proof of quota or inference success. */
export function openCodeAvailable(): boolean {
	return openCodeEnabled() && openCodeModels().length > 0;
}
setOpenCodeRuntimeAdmission(openCodeEnabled);

/** The hidden agent every LearnHarness session runs under: it replaces the
 * coding agent's system prompt and denies OpenCode's native tools. */
export const OPENCODE_AGENT_FILE_CONTENT = `---
description: Model runtime for the LearnHarness tutor. Used only by sessions LearnHarness creates.
mode: primary
hidden: true
permissions:
  - action: "*"
    resource: "*"
    effect: deny
  - action: "${OPENCODE_TOOL_NAMESPACE}_*"
    resource: "*"
    effect: allow
---

You are the model runtime for LearnHarness, a tutoring application. Your complete operating instructions are supplied in the \`${OPENCODE_SYSTEM_ENTRY}\` context block of this session; follow them exactly. Use only the \`${OPENCODE_TOOL_NAMESPACE}_*\` tools. Conversation history from earlier turns may be supplied as a labelled transcript in the first user message.
`;

export function openCodeAgentFile(): string {
	const config = process.env.XDG_CONFIG_HOME?.trim() || join(/* turbopackIgnore: true */ homedir(), ".config");
	return join(/* turbopackIgnore: true */ config, "opencode", "agents", `${OPENCODE_AGENT_ID}.md`);
}

/** Writes only a missing file. A changed file is reported, never overwritten. */
export function ensureOpenCodeAgentFile(file = openCodeAgentFile()): boolean {
	if (existsSync(/* turbopackIgnore: true */ file)) return readFileSync(/* turbopackIgnore: true */ file, "utf8") === OPENCODE_AGENT_FILE_CONTENT;
	mkdirSync(join(/* turbopackIgnore: true */ file, ".."), { recursive: true });
	writeFileSync(/* turbopackIgnore: true */ file, OPENCODE_AGENT_FILE_CONTENT, { mode: 0o600 });
	return true;
}

const STATE_KEY = Symbol.for("lh.opencode.catalog-state");
interface CatalogState { status?: OpenCodeStatus; checkedAt: number; inflight?: Promise<OpenCodeStatus> }
const stateGlobal = globalThis as typeof globalThis & { [STATE_KEY]?: CatalogState };

const SUCCESS_TTL_MS = 5 * 60_000;
const FAILURE_TTL_MS = 15_000;

/** Reads the service version and model catalog through OpenCode's own API.
 * Only the projected model list and a sanitized status are cached. */
export async function refreshOpenCodeCatalog({ force = false, runtime = serviceRuntime }: { force?: boolean; runtime?: OpenCodeRuntime } = {}): Promise<OpenCodeStatus> {
	if (!openCodeEnabled()) {
		setOpenCodeModels([]);
		delete stateGlobal[STATE_KEY];
		return { state: "disabled", version: null };
	}
	const state = stateGlobal[STATE_KEY] ??= { checkedAt: 0 };
	if (state.inflight) return state.inflight;
	if (!force && state.status && Date.now() - state.checkedAt < (state.status.modelCount ? SUCCESS_TTL_MS : FAILURE_TTL_MS)) return state.status;
	state.inflight = (async (): Promise<OpenCodeStatus> => {
		if (force) resetOpenCodeConnection();
		let status: OpenCodeStatus;
		try {
			const version = await runtime.version();
			const agentInstalled = ensureOpenCodeAgentFile();
			const models = modelsFromOpenCode(await runtime.listModels(openCodeRuntimeDirectory()));
			setOpenCodeModels(models);
			status = { state: "connected", version, modelCount: models.length, agentInstalled,
				...(models.length ? {} : { catalogError: "OpenCode listed no tool-capable chat models. Check `opencode models` and your sign-in." }),
				...(agentInstalled ? {} : { catalogError: `${openCodeAgentFile()} differs from the expected LearnHarness agent. Remove it to let LearnHarness reinstall it.` }) };
		} catch {
			setOpenCodeModels([]);
			status = { state: "not-found", version: null };
		}
		state.status = status;
		state.checkedAt = Date.now();
		return status;
	})().finally(() => { delete state.inflight; });
	return state.inflight;
}

export function openCodeDiscoveryNeeded(): boolean {
	return openCodeEnabled() && !stateGlobal[STATE_KEY]?.status;
}
