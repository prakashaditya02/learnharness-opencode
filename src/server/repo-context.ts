import { ENGINEERING_SUMMARY_MAX_LENGTH, OPENCODE_SESSION_ID_PATTERN, REPO_TASK_MAX_LENGTH, type EngineeringContext, type RepoAttachment, type RepoSnapshot } from "../core/contracts/repo.ts";
import { openCodeSessionTitle } from "../agent/opencode/runtime.ts";
import { openCodeEnabled } from "./opencode-config.ts";
import { resolvePolicy } from "../agent/tools/file-access.ts";
import { checkRepoRoot, repoSnapshot } from "../agent/tools/repo.ts";
import { fileAccessPolicy } from "./file-access.ts";

export type RepoAttachmentResult =
	| { ok: true; repo: RepoAttachment; snapshot: RepoSnapshot }
	| { ok: false; error: string };

/** POST /api/chats `repo: { path, task? }` → a checked attachment and its
 *  creation-time snapshot, under the same guards as the file tools. */
export async function prepareRepoAttachment(raw: unknown): Promise<RepoAttachmentResult> {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { ok: false, error: "repo must be an object with a path" };
	const { path, task, ...rest } = raw as Record<string, unknown>;
	if (Object.keys(rest).length) return { ok: false, error: `unknown repo field "${Object.keys(rest)[0]}" (supported: path, task)` };
	if (typeof path !== "string" || !path.trim()) return { ok: false, error: "repo.path must be a non-empty string" };
	if (task !== undefined && typeof task !== "string") return { ok: false, error: "repo.task must be a string" };
	const trimmedTask = task?.trim();
	if (trimmedTask && trimmedTask.length > REPO_TASK_MAX_LENGTH) return { ok: false, error: `repo.task is longer than ${REPO_TASK_MAX_LENGTH} characters` };
	let root: string;
	try { root = checkRepoRoot(path, resolvePolicy(fileAccessPolicy())); }
	catch (error) { return { ok: false, error: error instanceof Error ? error.message : String(error) }; }
	const repo: RepoAttachment = { root, ...(trimmedTask ? { task: trimmedTask } : {}) };
	return { ok: true, repo, snapshot: await repoSnapshot(repo) };
}

export type EngineeringContextResult = { ok: true; engineering: EngineeringContext } | { ok: false; error: string };

/** POST /api/chats `engineering: { opencodeSessionId, summary }` from the
 *  `/learn` hand-off. The directory is the attached repository's root; the
 *  title is looked up best-effort when OpenCode is enabled. */
export async function prepareEngineeringContext(
	raw: unknown,
	directory: string,
	lookupTitle: (sessionID: string) => Promise<string | undefined> = (id) => openCodeEnabled() ? openCodeSessionTitle(id) : Promise.resolve(undefined),
): Promise<EngineeringContextResult> {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { ok: false, error: "engineering must be an object" };
	const { opencodeSessionId, summary, ...rest } = raw as Record<string, unknown>;
	if (Object.keys(rest).length) return { ok: false, error: `unknown engineering field "${Object.keys(rest)[0]}" (supported: opencodeSessionId, summary)` };
	if (typeof opencodeSessionId !== "string" || !OPENCODE_SESSION_ID_PATTERN.test(opencodeSessionId)) return { ok: false, error: "engineering.opencodeSessionId must be an OpenCode session ID (ses_…)" };
	const text = typeof summary === "string" ? summary.trim() : "";
	if (!text) return { ok: false, error: "engineering.summary must be a non-empty string" };
	if (text.length > ENGINEERING_SUMMARY_MAX_LENGTH) return { ok: false, error: `engineering.summary is longer than ${ENGINEERING_SUMMARY_MAX_LENGTH} characters` };
	const title = await lookupTitle(opencodeSessionId).catch(() => undefined);
	return { ok: true, engineering: { opencodeSessionId, directory, ...(title ? { title } : {}), summary: text } };
}
