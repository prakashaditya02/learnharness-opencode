import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Type } from "typebox";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { formatRepoSnapshot, REPO_CHANGES_LIMIT, type RepoAttachment, type RepoChange, type RepoCommit, type RepoSnapshot } from "../../core/contracts/repo.ts";
import { serverExecute } from "../tool-execute.ts";
import { resolveSourcePath } from "./fs-shared.ts";
import type { ResolvedFileAccessPolicy } from "./file-access.ts";

/**
 * The learner's repository: root validation, a read-only git snapshot, and
 * the `repo_status` tool. Git runs with hooks that could execute repository
 * code (fsmonitor) disabled, without optional locks, and never prompts.
 */

const GIT_TIMEOUT_MS = 5_000;
const RECENT_COMMITS = 5;

export const REPO_STATUS_TOOL = "repo_status";

function git(cwd: string, args: readonly string[]): Promise<string | null> {
	return new Promise((resolve) => {
		execFile("git", ["-c", "core.fsmonitor=false", "-c", "core.untrackedCache=false", "-C", cwd, ...args], {
			timeout: GIT_TIMEOUT_MS,
			maxBuffer: 4 * 1024 * 1024,
			env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0" },
			windowsHide: true,
		}, (error, stdout) => resolve(error ? null : stdout));
	});
}

/** Absolute or ~-relative, an existing directory, and readable under the
 *  file-tool guards (sensitive locations, File access settings). Returns
 *  the canonical root, or throws with a learner-facing reason. */
export function checkRepoRoot(raw: string, policy?: ResolvedFileAccessPolicy): string {
	const trimmed = raw.trim();
	const home = os.homedir();
	const expanded = trimmed === "~" || trimmed.startsWith("~/") || trimmed.startsWith(`~${path.sep}`) ? path.join(home, trimmed.slice(1)) : trimmed;
	if (!expanded || expanded.includes("\0") || !path.isAbsolute(expanded)) throw new Error("The repository folder must be an absolute path (or start with ~).");
	const root = resolveSourcePath(expanded, policy);
	let stat: fs.Stats;
	try { stat = fs.statSync(/* turbopackIgnore: true */ root); }
	catch { throw new Error(`The repository folder does not exist: ${expanded}`); }
	if (!stat.isDirectory()) throw new Error(`The repository path is not a folder: ${expanded}`);
	return root;
}

function commits(output: string | null): RepoCommit[] {
	return (output ?? "").split("\n").filter(Boolean).map((line) => {
		const [sha = "", subject = ""] = line.split("\0");
		return { sha, subject };
	});
}

/** `status --porcelain=v1 -z`: "XY path", with the original path as a
 *  separate entry after renames and copies. */
export function parsePorcelain(output: string): RepoChange[] {
	const entries = output.split("\0");
	const changes: RepoChange[] = [];
	for (let i = 0; i < entries.length; i++) {
		const entry = entries[i]!;
		if (entry.length < 4) continue;
		const status = entry.slice(0, 2);
		changes.push({ status, path: entry.slice(3) });
		if (status[0] === "R" || status[0] === "C") i++;
	}
	return changes;
}

export async function repoSnapshot(repo: RepoAttachment, options: { recentCommits?: number } = {}): Promise<RepoSnapshot> {
	const snapshot: RepoSnapshot = { root: repo.root, ...(repo.task ? { task: repo.task } : {}), takenAt: new Date().toISOString() };
	const top = (await git(repo.root, ["rev-parse", "--show-toplevel"]))?.trim();
	if (!top) return snapshot;
	const [branch, head, status, recent] = await Promise.all([
		git(repo.root, ["symbolic-ref", "--quiet", "--short", "HEAD"]),
		git(repo.root, ["log", "-1", "--format=%h%x00%s"]),
		git(repo.root, ["status", "--porcelain=v1", "-z", "--untracked-files=normal"]),
		options.recentCommits ? git(repo.root, ["log", `-${options.recentCommits}`, "--format=%h%x00%s"]) : Promise.resolve(null),
	]);
	const changes = parsePorcelain(status ?? "");
	const [headCommit] = commits(head);
	snapshot.git = {
		root: path.resolve(top),
		...(branch?.trim() ? { branch: branch.trim() } : {}),
		...(headCommit ? { head: headCommit } : {}),
		changes: changes.slice(0, REPO_CHANGES_LIMIT),
		moreChanges: Math.max(0, changes.length - REPO_CHANGES_LIMIT),
		...(options.recentCommits ? { recent: commits(recent) } : {}),
	};
	return snapshot;
}

const repoStatusInput = Type.Object({});

export function createRepoStatusTool(repo: RepoAttachment): AgentTool<typeof repoStatusInput> {
	return {
		name: REPO_STATUS_TOOL,
		label: "Repository status",
		description: "Show the learner's repository as it is now: root, branch, HEAD commit, uncommitted changes and the last few commits. Read-only.",
		parameters: repoStatusInput,
		execute: serverExecute(REPO_STATUS_TOOL, repoStatusInput, async () => {
			checkRepoRoot(repo.root);
			return formatRepoSnapshot(await repoSnapshot(repo, { recentCommits: RECENT_COMMITS }));
		}),
	};
}
