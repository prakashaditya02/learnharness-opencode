/** LearnHarness's stored provider ID for models served by the local OpenCode
 * runtime. Distinct from Pi's API-key `opencode`/`opencode-go` providers. */
export const OPENCODE_PROVIDER = "opencode-runtime";

/** The hidden OpenCode agent that LearnHarness sessions run under. */
export const OPENCODE_AGENT_ID = "learnharness";

/** Service and catalog discovery only. Never an authentication, quota, or billing verdict. */
export interface OpenCodeStatus {
	state: "not-found" | "connected" | "disabled";
	version: string | null;
	modelCount?: number;
	/** The hidden agent file is installed with the expected contents. */
	agentInstalled?: boolean;
	catalogError?: string;
}
