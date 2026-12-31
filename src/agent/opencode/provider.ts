import { createProvider, type Api, type Provider, type SimpleStreamOptions, type StreamFunction } from "@earendil-works/pi-ai";

import { openCodeModels } from "./catalog.ts";
import { OPENCODE_PROVIDER } from "./constants.ts";

/** Models come from the local OpenCode service's live catalog; OpenCode owns
 * authentication, so LearnHarness resolves no key for this provider. */
export function createOpenCodeProvider(streamSimple: StreamFunction<Api, SimpleStreamOptions>): Provider {
	const base = createProvider({
		id: OPENCODE_PROVIDER,
		name: "OpenCode",
		auth: { apiKey: { name: "OpenCode service", resolve: async () => ({ auth: {}, source: "opencode service" }) } },
		models: [],
		api: { stream: streamSimple, streamSimple },
	});
	return { ...base, getModels: () => openCodeModels(), getAllModels: () => openCodeModels() };
}
