import { removeLeftoverOpenCodeSessions } from "../agent/opencode/stream.ts";
import { installLearnCommand, learnCommandFile, learnCommandState } from "./opencode-learn-command.ts";
import { openCodeEnabled, refreshOpenCodeCatalog } from "./opencode-config.ts";
import { subscriptionRequestOrigin } from "./web-subscription-http.ts";

/** Explicit Settings check: bypass the cached service and model metadata. */
export async function openCodeServiceStatus(force = true) {
	return refreshOpenCodeCatalog({ force });
}

const HEADERS = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };

/** Same-origin browser intent, not user authentication. No CORS grants. */
function refusal(request: Request, method: string, enabled: () => boolean): Response | null {
	const origin = subscriptionRequestOrigin(request);
	const supplied = request.headers.get("origin");
	if (request.method !== method || !origin
		|| request.headers.get("x-learnharness-opencode") !== "1"
		|| request.headers.get("sec-fetch-site") === "cross-site"
		|| (supplied !== null && supplied !== origin)) {
		return Response.json({ error: "OpenCode checks require a same-origin LearnHarness request." }, { status: 403, headers: HEADERS });
	}
	if (!enabled()) return Response.json({ error: "OpenCode is disabled." }, { status: 403, headers: HEADERS });
	return null;
}

export async function openCodeStatusResponse(
	request: Request,
	inspect = openCodeServiceStatus,
	enabled = openCodeEnabled,
): Promise<Response> {
	return refusal(request, "GET", enabled)
		?? Response.json(await inspect(new URL(request.url).searchParams.get("refresh") !== "cached"), { headers: HEADERS });
}

/** Settings → "Clean up tutor sessions": removes tutor sessions left in OpenCode by earlier runs. */
export async function openCodeSessionsCleanupResponse(
	request: Request,
	cleanup = removeLeftoverOpenCodeSessions,
	enabled = openCodeEnabled,
): Promise<Response> {
	const refused = refusal(request, "DELETE", enabled);
	if (refused) return refused;
	try {
		return Response.json({ removed: await cleanup() }, { headers: HEADERS });
	} catch {
		return Response.json({ error: "OpenCode background service not found." }, { status: 503, headers: HEADERS });
	}
}

/** Settings → "Install /learn command": GET reports the file's state; POST
 *  writes it, replacing a differing file only with `{ "replace": true }`. */
export async function openCodeLearnCommandResponse(
	request: Request,
	enabled = openCodeEnabled,
	file = learnCommandFile(),
): Promise<Response> {
	const refused = refusal(request, request.method === "POST" ? "POST" : "GET", enabled);
	if (refused) return refused;
	if (request.method === "GET") return Response.json({ state: learnCommandState(file), file }, { headers: HEADERS });
	const body = await request.json().catch(() => ({})) as { replace?: unknown };
	try {
		const state = installLearnCommand(body?.replace === true, file);
		if (state === "refused") return Response.json({ error: "The existing /learn command differs; confirm to replace it.", state: "differs", file }, { status: 409, headers: HEADERS });
		return Response.json({ state, file }, { headers: HEADERS });
	} catch {
		return Response.json({ error: `Could not write ${file}.` }, { status: 500, headers: HEADERS });
	}
}
