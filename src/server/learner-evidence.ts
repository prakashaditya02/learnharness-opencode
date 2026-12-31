/**
 * The learner-evidence stage's runner and read side.
 *
 * Runs after a teach session's turn settles, and again after its extraction
 * merges: locates repository applications for the session's propositions,
 * then judges his eligible answers and messages in batches. Single-flight
 * per chat; a trigger during a run schedules one more pass.
 */
import * as fs from "node:fs";
import { randomBytes } from "node:crypto";
import type { PiEngine } from "../agent/models.ts";
import { runEvidenceJudge } from "../agent/subagents/learner-evidence.ts";
import type { ChatStore, CoverageLedger, EvidenceStore, GraphStore } from "../core/ports.ts";
import { getGraph } from "../core/graph.ts";
import {
	applicationsByNode, understandingByNode,
	type NodeUnderstanding, type RepoApplication,
} from "../core/contracts/evidence.ts";
import { eligibleLearnerItems, evidenceRows, locateApplications, sessionPropositions, withoutNodes, type EvidenceJudgment, type LearnerItem } from "../core/learner-evidence.ts";
import type { GraphNode } from "../core/contracts/graph.ts";

export const EVIDENCE_BATCH_ITEMS = 30;

export interface EvidenceRunDeps {
	chatStore: ChatStore;
	graphStore: GraphStore;
	coverage: CoverageLedger;
	evidenceStore: EvidenceStore;
	engine: () => PiEngine | undefined;
	judge?: (opts: { chatId: string; engine: PiEngine | undefined; items: readonly LearnerItem[]; candidates: readonly GraphNode[]; signal?: AbortSignal }) => Promise<EvidenceJudgment[]>;
	isFile?: (absolute: string) => boolean;
	now?: () => string;
	/** Checked before each write: false once the chat is being deleted. */
	canWrite?: () => boolean;
}

export interface EvidenceRunStats { applications: number; judged: number; evidence: number }

const newId = (prefix: string) => () => `${prefix}_${randomBytes(8).toString("hex")}`;
const isFileOnDisk = (absolute: string) => {
	try { return fs.statSync(/* turbopackIgnore: true */ absolute).isFile(); } catch { return false; }
};

export async function runLearnerEvidence(deps: EvidenceRunDeps, chatId: string, signal?: AbortSignal): Promise<EvidenceRunStats> {
	const stats: EvidenceRunStats = { applications: 0, judged: 0, evidence: 0 };
	const now = deps.now ?? (() => new Date().toISOString());
	const writable = () => deps.canWrite?.() !== false && !signal?.aborted;
	const record = deps.chatStore.getChat(chatId);
	if (!record) return stats;
	const nodes = getGraph(deps.graphStore).nodes;

	const applications = locateApplications(record, nodes, deps.evidenceStore.readApplications(), deps.isFile ?? isFileOnDisk, now(), newId("app"));
	if (applications.length && writable()) {
		for (const row of applications) deps.evidenceStore.appendApplication(row);
		stats.applications = applications.length;
	}

	const candidates = sessionPropositions(nodes, chatId);
	const pending = eligibleLearnerItems(record, deps.coverage.read(), deps.evidenceStore.readCoverage());
	if (!pending.length) return stats;
	// Teaching before these items has been extracted and yielded nothing:
	// there is no proposition they could be about.
	const engine = candidates.length ? deps.engine() : undefined;
	if (candidates.length && !engine) return stats;
	const judge = deps.judge ?? runEvidenceJudge;
	for (let start = 0; start < pending.length; start += EVIDENCE_BATCH_ITEMS) {
		const items = pending.slice(start, start + EVIDENCE_BATCH_ITEMS);
		const judgments = candidates.length ? await judge({ chatId, engine, items, candidates, signal }) : [];
		if (!writable()) return stats;
		const at = now();
		for (const row of evidenceRows(judgments, items, chatId, at, newId("ev"))) deps.evidenceStore.appendEvidence(row);
		for (const item of items) deps.evidenceStore.appendCoverage({ chatId, messageId: item.messageId, foldedAt: at });
		stats.judged += items.length;
		stats.evidence += judgments.length;
	}
	return stats;
}

const running = new Map<string, { again: boolean }>();

/** Fire-and-forget: run now, or once more after the current run. */
export function triggerLearnerEvidence(deps: EvidenceRunDeps, chatId: string, after?: Promise<unknown>): void {
	if (process.env.NODE_ENV === "test") return;
	void Promise.resolve(after).catch(() => undefined).then(async () => {
		const active = running.get(chatId);
		if (active) { active.again = true; return; }
		const state = { again: true };
		running.set(chatId, state);
		try {
			while (state.again) {
				state.again = false;
				const stats = await runLearnerEvidence(deps, chatId);
				if (stats.applications || stats.evidence)
					console.info(`[chat ${chatId}] learner evidence: ${stats.evidence} verdict(s) over ${stats.judged} item(s), ${stats.applications} repository application(s)`);
			}
		} catch (err) {
			console.error(`[chat ${chatId}] learner evidence failed:`, err);
		} finally {
			running.delete(chatId);
		}
	});
}

export function isLearnerEvidenceRunning(chatId: string): boolean {
	return running.has(chatId);
}

export interface LearnerUnderstandingView {
	understanding: Record<string, NodeUnderstanding>;
	applications: Record<string, RepoApplication[]>;
}

/** Joined against the live graph: rows for deleted propositions are dropped. */
export function learnerUnderstanding(deps: { graphStore: GraphStore; evidenceStore: EvidenceStore }): LearnerUnderstandingView {
	const live = new Set(getGraph(deps.graphStore).nodes.map((node) => node.id));
	return {
		understanding: understandingByNode(deps.evidenceStore.readEvidence().filter((row) => live.has(row.nodeId))),
		applications: applicationsByNode(deps.evidenceStore.readApplications().filter((row) => live.has(row.nodeId))),
	};
}

/** Every row citing these chats goes when they are deleted, in either mode:
 *  the citation would dangle. */
export function forgetEvidenceOfChats(store: EvidenceStore, chatIds: ReadonlySet<string>): void {
	if (!chatIds.size) return;
	const keep = <T extends { chatId: string }>(rows: T[]) => rows.filter((row) => !chatIds.has(row.chatId));
	const evidence = store.readEvidence(), applications = store.readApplications(), coverage = store.readCoverage();
	const next = { evidence: keep(evidence), applications: keep(applications), coverage: keep(coverage) };
	store.rewrite({
		...(next.evidence.length !== evidence.length ? { evidence: next.evidence } : {}),
		...(next.applications.length !== applications.length ? { applications: next.applications } : {}),
		...(next.coverage.length !== coverage.length ? { coverage: next.coverage } : {}),
	});
}

export function forgetEvidenceOfNode(store: EvidenceStore, nodeId: string): void {
	const evidence = store.readEvidence(), applications = store.readApplications();
	const next = { evidence: withoutNodes(evidence, new Set([nodeId])), applications: withoutNodes(applications, new Set([nodeId])) };
	store.rewrite({
		...(next.evidence.length !== evidence.length ? { evidence: next.evidence } : {}),
		...(next.applications.length !== applications.length ? { applications: next.applications } : {}),
	});
}
