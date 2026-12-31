export { OPENCODE_AGENT_ID, OPENCODE_PROVIDER } from "../../core/contracts/opencode.ts";

export const OPENCODE_API = "opencode-runtime";

/** Prefix of every client-hosted MCP server name; the hidden agent allows `learnharness_*` tools. */
export const OPENCODE_TOOL_NAMESPACE = "learnharness";

/** Session instruction-entry key that carries LearnHarness's system prompt. */
export const OPENCODE_SYSTEM_ENTRY = "learnharness.system";

export const OpenCodeError = {
	ServiceNotFound: "The OpenCode background service is not running. Start OpenCode (or run `opencode service status`) and try again.",
	Disabled: "OpenCode is disabled in Settings → Providers → External CLI.",
	ModelUnavailable: "The selected OpenCode model is unavailable. Check `opencode models` and your OpenCode sign-in.",
} as const;
