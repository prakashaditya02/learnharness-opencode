/**
 * The learner-evidence stage's pure seams (contracts/evidence.ts).
 *
 * Evidence is judged from LEARNER items only: his graded answers and his own
 * messages. An item is eligible once every teaching message before it, and
 * some teaching after it (or the whole session), has been extracted into
 * the graph, so the propositions it could be about already exist; it is
 * judged once (evidence coverage). Repository
 * applications are located without a model: a proposition extracted from a
 * tutor message that cites a file in the attached repository is linked to
 * that file.
 */
import * as path from "node:path";
import type { ChatRecord } from "./contracts/chat.ts";
import type { CoverageEntry, GraphNode } from "./contracts/graph.ts";
import type { RepoContextDetails } from "./contracts/repo.ts";
import type { EvidenceCoverageEntry, EvidenceVerdict, LearnerEvidence, RepoApplication } from "./contracts/evidence.ts";
import { coverageOf, messageViewLines } from "./coverage.ts";
import { projectSessionEvidence, type SessionEvidenceEvent } from "./session-evidence.ts";
import type { LhMessage } from "./native-messages.ts";

export interface LearnerItem {
	/** The cited message: the answer's tool result, or his message. */
	messageId: string;
	messageIndex: number;
	kind: "answer" | "message";
	answeredAt: string;
	callId?: string;
	question?: string;
	options?: string[];
	/** What he answered, rendered. */
	answer: string;
	grade?: { correct?: boolean; confidence?: number };
	/** The tutor's last words before his message: context, not evidence. */
	context?: string;
}

const CONTEXT_CHARS = 400;
const iso = (ms: number | null, fallback: string) => ms === null ? fallback : new Date(ms).toISOString();
const clip = (text: string, max: number) => text.length > max ? `${text.slice(0, max)}…` : text;

function renderAnswer(event: SessionEvidenceEvent): string {
	const parts: string[] = [];
	if (event.choices?.length) parts.push(`chose ${event.choices.map((c) => `${c.letter ? `${c.letter}. ` : ""}${c.label}`).join("; ")}`);
	if (event.otherText) parts.push(`wrote "${event.otherText}"`);
	if (event.text) parts.push(`wrote "${event.text}"`);
	if (event.thinking) parts.push(`his reasoning: "${event.thinking}"`);
	if (event.readingThinking) parts.push(`his reading of the question: "${event.readingThinking}"`);
	return parts.join("; ");
}

/** His answers and messages not yet judged, oldest first, that come after
 *  extracted teaching only. Skipped and "don't know" answers carry no
 *  verdict and are not items. */
export function eligibleLearnerItems(
	record: ChatRecord,
	extraction: readonly CoverageEntry[],
	judged: readonly EvidenceCoverageEntry[],
): LearnerItem[] {
	const projected = projectSessionEvidence(record);
	if (!projected) return [];
	const { slots, uncovered } = coverageOf(record.messages, extraction, record.id);
	const open = new Set(uncovered);
	const covered = slots.flatMap((slot, i) => slot.tokens > 0 && !open.has(i) ? [i] : []);
	// Nothing extracted yet: no proposition exists for anything to be about.
	if (!covered.length) return [];
	const frontier = uncovered.length ? Math.min(...uncovered) : Infinity;
	// With teaching still unextracted, an item also waits for extracted
	// teaching after it: what he answers is often taught later on.
	const horizon = uncovered.length ? Math.max(...covered) : Infinity;
	const done = new Set(judged.filter((row) => row.chatId === record.id).map((row) => row.messageId));
	const poses = new Map<string, SessionEvidenceEvent>();
	const items = new Map<string, LearnerItem>();
	let lastTutor: string | undefined;
	const fallback = record.updatedAt ?? new Date(0).toISOString();
	for (const event of projected.events) {
		if (event.kind === "tutor_text") { lastTutor = event.text; continue; }
		if (event.kind === "question") {
			if (event.callId) poses.set(event.callId, event);
			lastTutor = event.text;
			continue;
		}
		if (event.messageIndex >= frontier || event.messageIndex >= horizon || done.has(event.messageId)) continue;
		if (event.kind === "answer") {
			if (event.dismissed || event.dontKnow) continue;
			const answer = renderAnswer(event);
			if (!answer) continue;
			const pose = event.callId ? poses.get(event.callId) : undefined;
			const grade = event.correct !== undefined || event.confidence !== undefined
				? { ...(event.correct !== undefined ? { correct: event.correct } : {}), ...(event.confidence !== undefined ? { confidence: event.confidence } : {}) }
				: undefined;
			items.set(event.messageId, {
				messageId: event.messageId, messageIndex: event.messageIndex, kind: "answer", answeredAt: iso(event.atMs, fallback),
				...(event.callId ? { callId: event.callId } : {}),
				...(pose?.text ? { question: pose.text } : {}),
				...(pose?.options?.length ? { options: pose.options.map((o) => o.label) } : {}),
				answer, ...(grade ? { grade } : {}),
			});
		} else if (event.kind === "learner_text" && event.text?.trim()) {
			const existing = items.get(event.messageId);
			if (existing) { existing.answer += `\n${event.text.trim()}`; continue; }
			items.set(event.messageId, {
				messageId: event.messageId, messageIndex: event.messageIndex, kind: "message", answeredAt: iso(event.atMs, fallback),
				answer: event.text.trim(), ...(lastTutor ? { context: clip(lastTutor.trim(), CONTEXT_CHARS) } : {}),
			});
		}
	}
	return [...items.values()].sort((a, b) => a.messageIndex - b.messageIndex);
}

/** The propositions this session taught or touched: the candidates his items can be about. */
export function sessionPropositions(nodes: readonly GraphNode[], chatId: string): GraphNode[] {
	return nodes.filter((node) => node.provenance.some((p) => p.chatId === chatId));
}

export interface EvidenceJudgment {
	item: string;
	nodeId: string;
	verdict: EvidenceVerdict;
	note: string;
}

export const NOTE_MAX_CHARS = 400;

/** The submit seam's laws: cite a batch item and a candidate proposition,
 *  never "demonstrated" against a wrong graded answer, one verdict per
 *  item and proposition. */
export function evidenceProblem(judgments: readonly EvidenceJudgment[], items: readonly LearnerItem[], candidates: ReadonlySet<string>): string | null {
	const byId = new Map(items.map((item) => [item.messageId, item]));
	const seen = new Set<string>();
	for (const j of judgments) {
		const item = byId.get(j.item);
		if (!item) return `Unknown item "${j.item}": cite an item id exactly as listed.`;
		if (!candidates.has(j.nodeId)) return `Unknown proposition "${j.nodeId}": cite a proposition id exactly as listed.`;
		if (j.verdict === "demonstrated" && item.grade?.correct === false)
			return `Item "${j.item}" was graded incorrect, so it cannot demonstrate "${j.nodeId}". Use partial or misconception, or leave it out.`;
		if (!j.note.trim()) return `The note for item "${j.item}" and "${j.nodeId}" is empty: say what he showed or believes.`;
		if (j.note.length > NOTE_MAX_CHARS) return `The note for item "${j.item}" is longer than ${NOTE_MAX_CHARS} characters.`;
		const key = `${j.item}\0${j.nodeId}`;
		if (seen.has(key)) return `Item "${j.item}" is judged twice for "${j.nodeId}": give one verdict.`;
		seen.add(key);
	}
	return null;
}

export function evidenceRows(judgments: readonly EvidenceJudgment[], items: readonly LearnerItem[], chatId: string, now: string, newId: () => string): LearnerEvidence[] {
	const byId = new Map(items.map((item) => [item.messageId, item]));
	return judgments.map((j) => {
		const item = byId.get(j.item)!;
		return {
			id: newId(), nodeId: j.nodeId, verdict: j.verdict, chatId, messageId: item.messageId,
			...(item.callId ? { callId: item.callId } : {}), ...(item.grade ? { grade: item.grade } : {}),
			note: j.note.trim(), answeredAt: item.answeredAt, createdAt: now,
		};
	});
}

/** The extractor-facing rendering of a batch. */
export function renderItems(items: readonly LearnerItem[]): string {
	return items.map((item) => {
		const lines = [`[item ${item.messageId}] ${item.kind === "answer" ? "his answer to a question" : "his message"}`];
		if (item.context) lines.push(`  Context (the tutor's last words, NOT evidence): ${item.context}`);
		if (item.question) lines.push(`  Question: ${item.question}`);
		if (item.options) lines.push(`  Options: ${item.options.join(" | ")}`);
		if (item.grade) {
			const graded = item.grade.correct === undefined ? "" : item.grade.correct ? "graded correct" : "graded INCORRECT";
			const confidence = item.grade.confidence === undefined ? "" : `confidence ${item.grade.confidence}`;
			lines.push(`  Grade: ${[graded, confidence].filter(Boolean).join(", ")}`);
		}
		lines.push(`  He: ${item.answer.replace(/\n/g, "\n      ")}`);
		return lines.join("\n");
	}).join("\n\n");
}

export function renderCandidates(nodes: readonly GraphNode[]): string {
	return nodes.map((node) => `- ${node.id}: ${node.name} — ${node.statement}`).join("\n");
}

// ─── repository applications ───────────────────────────────────────────────

const PATH_MENTION = /(?:^|[\s`'"(\[])((?:\/|\.{1,2}\/)?[\w.-]+(?:\/[\w.-]+)*\.[A-Za-z][\w]*)(?::(\d+))?/g;
const SYMBOL = /`([A-Za-z_]\w*(?:::[A-Za-z_]\w*)*)(?:\(\))?`/g;

function repoDetails(record: ChatRecord): RepoContextDetails | undefined {
	const marker = record.messages.find((m) => (m as { customType?: string }).customType === "repo-context") as { details?: RepoContextDetails } | undefined;
	return marker?.details;
}

/** One tutor message's citations of files under `root`: (absolute path, line, symbol). */
export function fileCitations(text: string, root: string, isFile: (absolute: string) => boolean): { absolute: string; line?: number; symbol?: string }[] {
	const out: { absolute: string; line?: number; symbol?: string }[] = [];
	for (const line of text.split("\n")) {
		const mentions = [...line.matchAll(PATH_MENTION)];
		if (!mentions.length) continue;
		for (const match of mentions) {
			const raw = match[1]!;
			const absolute = path.resolve(root, raw);
			if (absolute !== root && !absolute.startsWith(`${root}${path.sep}`)) continue;
			if (!isFile(absolute)) continue;
			const symbol = [...line.matchAll(SYMBOL)].map((s) => s[1]!).find((s) => !raw.endsWith(s));
			out.push({ absolute, ...(match[2] ? { line: Number(match[2]) } : {}), ...(symbol ? { symbol } : {}) });
		}
	}
	return out;
}

/** Applications for the session's propositions from the tutor messages they
 *  were extracted from, minus those already recorded. */
export function locateApplications(
	record: ChatRecord,
	nodes: readonly GraphNode[],
	existing: readonly RepoApplication[],
	isFile: (absolute: string) => boolean,
	now: string,
	newId: () => string,
): RepoApplication[] {
	const repo = repoDetails(record);
	if (!repo?.root) return [];
	const repoRoot = repo.git?.root ?? repo.root;
	const commit = repo.git?.head?.sha;
	const keys = new Set(existing.map((a) => `${a.nodeId}\0${a.repo}\0${a.path}\0${a.line ?? ""}`));
	const messages = new Map(record.messages.map((m) => [m.id, m]));
	const out: RepoApplication[] = [];
	for (const node of sessionPropositions(nodes, record.id)) {
		for (const point of node.provenance) {
			if (point.chatId !== record.id) continue;
			const message = messages.get(point.messageId) as LhMessage | undefined;
			if (!message) continue;
			const text = messageViewLines(message, message.id).map((l) => l.replace(/^TEACHER \[[^\]]*\] /, "")).join("\n");
			for (const cite of fileCitations(text, repo.root, isFile)) {
				const rel = path.relative(repoRoot, cite.absolute);
				const key = `${node.id}\0${repoRoot}\0${rel}\0${cite.line ?? ""}`;
				if (keys.has(key)) continue;
				keys.add(key);
				out.push({
					id: newId(), nodeId: node.id, repo: repoRoot, path: rel,
					...(cite.line ? { line: cite.line } : {}), ...(cite.symbol ? { symbol: cite.symbol } : {}), ...(commit ? { commit } : {}),
					chatId: record.id, messageId: message.id, createdAt: now,
				});
			}
		}
	}
	return out;
}

// ─── deletion ─────────────────────────────────────────────────────────────

/** What survives a chat's deletion: every row citing the chat goes. */
export function withoutChat<T extends { chatId: string }>(rows: readonly T[], chatId: string): T[] {
	return rows.filter((row) => row.chatId !== chatId);
}

/** What survives when propositions die. */
export function withoutNodes<T extends { nodeId: string }>(rows: readonly T[], dead: ReadonlySet<string>): T[] {
	return rows.filter((row) => !dead.has(row.nodeId));
}
