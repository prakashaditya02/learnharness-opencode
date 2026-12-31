/**
 * Learner evidence and repository applications: two additive ledgers beside
 * the knowledge graph (data/graph/evidence.jsonl, applications.jsonl).
 *
 * The graph stays what it is: true propositions and the reasoning chains
 * among them, extracted from teaching. These ledgers record, per
 * proposition, what the LEARNER has shown about it, and where it lives in
 * his code. Every evidence row cites one learner answer or message; nothing
 * is ever recorded from the tutor's explanations alone, so "demonstrated"
 * always traces back to something he did. No graph format change: absent
 * files read as empty.
 */

export type EvidenceVerdict = "demonstrated" | "partial" | "misconception";
export const EVIDENCE_VERDICTS: readonly EvidenceVerdict[] = ["demonstrated", "partial", "misconception"];

/** One judgment of the learner's understanding of one proposition. */
export interface LearnerEvidence {
	/** "ev_" + random. */
	id: string;
	/** The graph proposition this is about. */
	nodeId: string;
	verdict: EvidenceVerdict;
	chatId: string;
	/** The learner's answer (tool result) or message this cites. */
	messageId: string;
	/** The graded question's tool call, when the evidence is an answer. */
	callId?: string;
	/** The grade as recorded with the answer (copied, never inferred). */
	grade?: { correct?: boolean; confidence?: number };
	/** What he showed, or for a misconception the belief he holds. One or two sentences. */
	note: string;
	/** When he answered (the cited message's time). */
	answeredAt: string;
	createdAt: string;
}

/** Where a proposition shows up in the learner's repository. */
export interface RepoApplication {
	/** "app_" + random. */
	id: string;
	nodeId: string;
	/** The git repository root, or the attached folder outside git. */
	repo: string;
	/** Relative to `repo`. */
	path: string;
	line?: number;
	symbol?: string;
	/** HEAD when the session started, if known. */
	commit?: string;
	chatId: string;
	/** The tutor message that read or cited this code. */
	messageId: string;
	note?: string;
	createdAt: string;
}

/** evidence-coverage.jsonl: a learner message or tutor message the evidence stage has read. */
export interface EvidenceCoverageEntry {
	chatId: string;
	messageId: string;
	foldedAt: string;
}

export type UnderstandingStatus = EvidenceVerdict | "unassessed";

export interface NodeUnderstanding {
	/** The most recent verdict. A proposition is "demonstrated" only while his
	 *  latest cited answer about it demonstrates it. */
	status: EvidenceVerdict;
	counts: Record<EvidenceVerdict, number>;
	/** Newest first. */
	evidence: LearnerEvidence[];
}

const byAnswerTime = (a: LearnerEvidence, b: LearnerEvidence) =>
	a.answeredAt === b.answeredAt ? a.createdAt.localeCompare(b.createdAt) : a.answeredAt.localeCompare(b.answeredAt);

/** Per proposition: the latest verdict, counts, and the cited evidence. */
export function understandingByNode(evidence: readonly LearnerEvidence[]): Record<string, NodeUnderstanding> {
	const out: Record<string, NodeUnderstanding> = {};
	for (const row of [...evidence].sort(byAnswerTime)) {
		const entry = out[row.nodeId] ??= { status: row.verdict, counts: { demonstrated: 0, partial: 0, misconception: 0 }, evidence: [] };
		entry.status = row.verdict;
		entry.counts[row.verdict]++;
		entry.evidence.unshift(row);
	}
	return out;
}

export function applicationsByNode(applications: readonly RepoApplication[]): Record<string, RepoApplication[]> {
	const out: Record<string, RepoApplication[]> = {};
	const seen = new Set<string>();
	for (const app of applications) {
		const key = `${app.nodeId}\0${app.repo}\0${app.path}\0${app.line ?? ""}\0${app.symbol ?? ""}`;
		if (seen.has(key)) continue;
		seen.add(key);
		(out[app.nodeId] ??= []).push(app);
	}
	return out;
}

/** The location as a learner reads it: path:line (symbol). */
export function formatApplication(app: RepoApplication): string {
	return `${app.path}${app.line ? `:${app.line}` : ""}${app.symbol ? ` (${app.symbol})` : ""}`;
}

export const isEvidenceVerdict = (value: unknown): value is EvidenceVerdict =>
	typeof value === "string" && (EVIDENCE_VERDICTS as readonly string[]).includes(value);
