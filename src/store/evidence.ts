/**
 * EvidenceStore — the fs JSONL adapter for the learner-evidence ledgers
 * (data/graph/evidence.jsonl, applications.jsonl, evidence-coverage.jsonl).
 * Same family guards as the graph ledgers: assert the format on read, stamp
 * lazily on append. Malformed lines are skipped, never guessed at.
 */
import { LEDGER_FILES } from "../../config.ts";
import { isEvidenceVerdict, type EvidenceCoverageEntry, type LearnerEvidence, type RepoApplication } from "../core/contracts/evidence.ts";
import type { EvidenceStore } from "../core/ports.ts";
import { assertGraphFormat, ensureGraphFormat } from "./graph-format.ts";
import { appendJsonlLine, readJsonlLines, writeJsonlAtomic } from "./jsonl.ts";

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isString = (v: unknown): v is string => typeof v === "string" && v.length > 0;
const optional = (v: unknown, check: (v: unknown) => boolean) => v === undefined || check(v);

export const isLearnerEvidence = (v: unknown): v is LearnerEvidence =>
	isRecord(v) && isString(v.id) && isString(v.nodeId) && isEvidenceVerdict(v.verdict) && isString(v.chatId) && isString(v.messageId)
	&& optional(v.callId, isString) && typeof v.note === "string" && isString(v.answeredAt) && isString(v.createdAt)
	&& optional(v.grade, (g) => isRecord(g) && optional(g.correct, (c) => typeof c === "boolean") && optional(g.confidence, (c) => typeof c === "number"));

export const isRepoApplication = (v: unknown): v is RepoApplication =>
	isRecord(v) && isString(v.id) && isString(v.nodeId) && isString(v.repo) && isString(v.path) && isString(v.chatId) && isString(v.messageId)
	&& optional(v.line, (l) => Number.isSafeInteger(l) && (l as number) > 0) && optional(v.symbol, isString) && optional(v.commit, isString)
	&& optional(v.note, (n) => typeof n === "string") && isString(v.createdAt);

const isCoverage = (v: unknown): v is EvidenceCoverageEntry =>
	isRecord(v) && isString(v.chatId) && isString(v.messageId) && isString(v.foldedAt);

function read<T>(file: string, valid: (v: unknown) => v is T): T[] {
	assertGraphFormat();
	return readJsonlLines(file).filter(valid);
}

function append<T>(file: string, row: T): void {
	ensureGraphFormat();
	appendJsonlLine(file, row);
}

export const evidenceStore: EvidenceStore = {
	readEvidence: () => read(LEDGER_FILES.evidence, isLearnerEvidence),
	appendEvidence: (row) => append(LEDGER_FILES.evidence, row),
	readApplications: () => read(LEDGER_FILES.applications, isRepoApplication),
	appendApplication: (row) => append(LEDGER_FILES.applications, row),
	readCoverage: () => read(LEDGER_FILES.evidenceCoverage, isCoverage),
	appendCoverage: (row) => append(LEDGER_FILES.evidenceCoverage, row),
	rewrite(next) {
		if (next.evidence) writeJsonlAtomic(LEDGER_FILES.evidence, next.evidence);
		if (next.applications) writeJsonlAtomic(LEDGER_FILES.applications, next.applications);
		if (next.coverage) writeJsonlAtomic(LEDGER_FILES.evidenceCoverage, next.coverage);
	},
};
