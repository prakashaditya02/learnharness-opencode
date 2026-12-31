import type { Api, Model, ThinkingLevel } from "@earendil-works/pi-ai";

import { OPENCODE_API, OPENCODE_PROVIDER } from "./constants.ts";
import type { OpenCodeModelInfo } from "./runtime.ts";

const CATALOG_KEY = Symbol.for("lh.opencode.models");
const ADMISSION_KEY = Symbol.for("lh.opencode.runtime-admission");
const catalogGlobal = globalThis as typeof globalThis & {
	[CATALOG_KEY]?: readonly Model<Api>[];
	[ADMISSION_KEY]?: () => boolean;
};

/** Server-composed fresh opt-in check; unconfigured contexts cannot dispatch. */
export function setOpenCodeRuntimeAdmission(provider: () => boolean): void {
	catalogGlobal[ADMISSION_KEY] = provider;
}
export function openCodeRuntimeAllowed(): boolean {
	return catalogGlobal[ADMISSION_KEY]?.() === true;
}

/** One in-memory catalog shared by picker and engine across Next route modules. */
export function openCodeModels(): readonly Model<Api>[] {
	return catalogGlobal[CATALOG_KEY] ?? [];
}
export function openCodeModel(id: string): Model<Api> | undefined {
	return openCodeModels().find((model) => model.id === id);
}
export function setOpenCodeModels(models: readonly Model<Api>[]): void {
	catalogGlobal[CATALOG_KEY] = models;
}

/** LearnHarness model IDs keep OpenCode's own `providerID/modelID` reference. */
export function openCodeModelId(info: Pick<OpenCodeModelInfo, "providerID" | "id">): string {
	return `${info.providerID}/${info.id}`;
}

export function parseOpenCodeModelId(id: string): { providerID: string; id: string } | undefined {
	const slash = id.indexOf("/");
	if (slash <= 0 || slash === id.length - 1) return undefined;
	return { providerID: id.slice(0, slash), id: id.slice(slash + 1) };
}

const LEVELS: readonly ThinkingLevel[] = ["minimal", "low", "medium", "high", "xhigh", "max"];

/** Pi thinking levels map onto OpenCode variants of the same name. `off`
 * uses a `none` variant when the model offers one; otherwise the model's
 * default variant applies and `off` is not offered as a distinct choice. */
export function variantLevelMap(variants: readonly { id: string }[] | undefined): Record<string, string | null> {
	const ids = new Set((variants ?? []).map((variant) => variant.id));
	const map: Record<string, string | null> = { off: ids.has("none") ? "none" : null };
	for (const level of LEVELS) map[level] = ids.has(level) ? level : null;
	return map;
}

/** Tool calling is required: every LearnHarness agent turn depends on it. */
export function usableOpenCodeModel(info: OpenCodeModelInfo): boolean {
	return (info.type ?? "chat") === "chat" && info.enabled !== false && info.status !== "deprecated"
		&& info.capabilities?.tools === true && typeof info.id === "string" && typeof info.providerID === "string";
}

export function modelFromOpenCode(info: OpenCodeModelInfo): Model<Api> {
	const thinkingLevelMap = variantLevelMap(info.variants);
	const reasoning = LEVELS.some((level) => thinkingLevelMap[level] !== null);
	return {
		id: openCodeModelId(info),
		name: `${info.name ?? info.id} (${info.providerID})`,
		api: OPENCODE_API,
		provider: OPENCODE_PROVIDER,
		baseUrl: "",
		input: info.capabilities?.input?.includes("image") ? ["text", "image"] : ["text"],
		reasoning,
		thinkingLevelMap: reasoning ? thinkingLevelMap : undefined,
		// Pi requires these placeholders. OpenCode owns routing and billing
		// (including subscriptions and free tiers), so LearnHarness reports unpriced.
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: info.limit?.input ?? info.limit?.context ?? 128_000,
		maxTokens: info.limit?.output ?? 32_000,
	};
}

export function modelsFromOpenCode(infos: readonly OpenCodeModelInfo[]): Model<Api>[] {
	const seen = new Set<string>();
	const models: Model<Api>[] = [];
	for (const info of infos) {
		if (!usableOpenCodeModel(info)) continue;
		const model = modelFromOpenCode(info);
		if (seen.has(model.id)) continue;
		seen.add(model.id);
		models.push(model);
	}
	return models.sort((a, b) => a.id.localeCompare(b.id));
}
