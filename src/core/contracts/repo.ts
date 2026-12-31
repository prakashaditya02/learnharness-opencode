/** A learner repository attached to a teach or practice session. `root` is
 * the folder the learner picked (it may sit inside a larger git work tree);
 * relative file-tool paths resolve against it. */
export interface RepoAttachment {
	root: string;
	/** What the learner is working on, in his words. */
	task?: string;
}

export interface RepoCommit {
	sha: string;
	subject: string;
}

export interface RepoChange {
	/** `git status --porcelain` XY code, e.g. " M", "A ", "??". */
	status: string;
	/** Relative to the git root. */
	path: string;
}

/** Repository state at one moment. Git fields are absent for a folder outside any git work tree. */
export interface RepoSnapshot {
	root: string;
	task?: string;
	takenAt: string;
	git?: {
		root: string;
		/** Absent when HEAD is detached. */
		branch?: string;
		/** Absent in a repository with no commits yet. */
		head?: RepoCommit;
		changes: RepoChange[];
		/** Changed files beyond the listed ones. */
		moreChanges: number;
		/** Newest first; only `repo_status` fills it. */
		recent?: RepoCommit[];
	};
}

export const REPO_TASK_MAX_LENGTH = 2000;
export const REPO_CHANGES_LIMIT = 50;

export function isRepoAttachment(value: unknown): value is RepoAttachment {
	if (!value || typeof value !== "object" || Array.isArray(value)) return false;
	const { root, task, ...rest } = value as Record<string, unknown>;
	return Object.keys(rest).length === 0 && typeof root === "string" && root.length > 0 && !root.includes("\0")
		&& (task === undefined || (typeof task === "string" && task.length <= REPO_TASK_MAX_LENGTH));
}

/** The snapshot as the model and the transcript card read it. */
export function formatRepoSnapshot(snapshot: RepoSnapshot): string {
	const lines = [`- Root: ${snapshot.root}`];
	const { git } = snapshot;
	if (!git) lines.push("- Git: not a git repository");
	else {
		if (git.root !== snapshot.root) lines.push(`- Git repository: ${git.root}`);
		lines.push(`- Branch: ${git.branch ?? "(detached HEAD)"}`);
		lines.push(`- HEAD: ${git.head ? `${git.head.sha} ${git.head.subject}` : "(no commits yet)"}`);
		if (git.changes.length === 0) lines.push("- Uncommitted changes: none");
		else {
			lines.push("- Uncommitted changes (paths relative to the git repository):");
			lines.push(...git.changes.map((change) => `  ${change.status} ${change.path}`));
			if (git.moreChanges > 0) lines.push(`  … and ${git.moreChanges} more`);
		}
		if (git.recent?.length) {
			lines.push("- Recent commits:");
			lines.push(...git.recent.map((commit) => `  ${commit.sha} ${commit.subject}`));
		}
	}
	if (snapshot.task) lines.push(`- Task: ${snapshot.task}`);
	return lines.join("\n");
}

/** The OpenCode engineering session a `/learn` hand-off came from. Read-only:
 *  LearnHarness never writes to that session. */
export interface EngineeringContext {
	opencodeSessionId: string;
	/** The folder the engineering session works in. */
	directory: string;
	title?: string;
	/** What the engineering agent says the work is, in its own words. */
	summary: string;
}

export const ENGINEERING_SUMMARY_MAX_LENGTH = 4000;
export const OPENCODE_SESSION_ID_PATTERN = /^ses_[A-Za-z0-9]{6,64}$/;

/** The repo-context marker's details: the snapshot, plus the hand-off when a session came from `/learn`. */
export type RepoContextDetails = RepoSnapshot & { engineering?: EngineeringContext };

export function isEngineeringContext(value: unknown): value is EngineeringContext {
	if (!value || typeof value !== "object" || Array.isArray(value)) return false;
	const { opencodeSessionId, directory, title, summary, ...rest } = value as Record<string, unknown>;
	return Object.keys(rest).length === 0
		&& typeof opencodeSessionId === "string" && OPENCODE_SESSION_ID_PATTERN.test(opencodeSessionId)
		&& typeof directory === "string" && directory.length > 0 && !directory.includes("\0")
		&& (title === undefined || typeof title === "string")
		&& typeof summary === "string" && summary.length > 0 && summary.length <= ENGINEERING_SUMMARY_MAX_LENGTH;
}

function shellQuote(value: string): string {
	return /^[\w@%+=:,./-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`;
}

/** The terminal command that reopens the engineering session. */
export function engineeringReturnCommand(engineering: EngineeringContext): string {
	return `cd ${shellQuote(engineering.directory)} && opencode -s ${engineering.opencodeSessionId}`;
}

export function formatEngineeringContext(engineering: EngineeringContext): string {
	return [
		`- Engineering session: ${engineering.title ? `${engineering.title} ` : ""}(OpenCode ${engineering.opencodeSessionId})`,
		"- What he was doing:",
		...engineering.summary.split("\n").map((line) => `  ${line}`),
	].join("\n");
}
