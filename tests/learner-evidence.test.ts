import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import type { ChatRecord } from "../src/core/contracts/chat.ts";
import type { CoverageEntry, GraphNode } from "../src/core/contracts/graph.ts";
import type { EvidenceCoverageEntry, LearnerEvidence, RepoApplication } from "../src/core/contracts/evidence.ts";
import { understandingByNode } from "../src/core/contracts/evidence.ts";
import type { ChatStore, CoverageLedger, EvidenceStore, GraphStore } from "../src/core/ports.ts";
import { coverageSlots } from "../src/core/coverage.ts";
import { eligibleLearnerItems, evidenceProblem, fileCitations, locateApplications, type EvidenceJudgment, type LearnerItem } from "../src/core/learner-evidence.ts";
import { evidencePrompt } from "../src/agent/subagents/learner-evidence.ts";
import { forgetEvidenceOfChats, forgetEvidenceOfNode, learnerUnderstanding, runLearnerEvidence } from "../src/server/learner-evidence.ts";
import { formatUnderstanding, proberGraphTools } from "../src/agent/tools/graph.ts";
import { isLearnerEvidence } from "../src/store/evidence.ts";
import type { PiEngine } from "../src/agent/models.ts";
import { cuedCheck } from "./helpers/session-query-fixtures.ts";
import type { LhMessage } from "../src/core/native-messages.ts";

const CHAT = cuedCheck.id;
const fullCoverage = (record: ChatRecord): CoverageEntry[] =>
	coverageSlots(record.messages).filter((s) => s.tokens > 0).map((s) => ({ chatId: record.id, fp: s.fp, tokens: s.tokens, foldedAt: "2025-02-15T00:00:00.000Z" }));
const node = (id: string, name: string, messageId = "msg_teach_prose", chatId = CHAT): GraphNode =>
	({ id, name, statement: `${name}, stated.`, aliases: [], createdAt: "2025-02-15T00:00:00.000Z", provenance: [{ chatId, messageId }] });

function memoryEvidenceStore(): EvidenceStore & { evidence: LearnerEvidence[]; applications: RepoApplication[]; coverage: EvidenceCoverageEntry[] } {
	const s = {
		evidence: [] as LearnerEvidence[], applications: [] as RepoApplication[], coverage: [] as EvidenceCoverageEntry[],
		readEvidence: () => [...s.evidence], appendEvidence: (row: LearnerEvidence) => { s.evidence.push(row); },
		readApplications: () => [...s.applications], appendApplication: (row: RepoApplication) => { s.applications.push(row); },
		readCoverage: () => [...s.coverage], appendCoverage: (row: EvidenceCoverageEntry) => { s.coverage.push(row); },
		rewrite(next: { evidence?: LearnerEvidence[]; applications?: RepoApplication[]; coverage?: EvidenceCoverageEntry[] }) {
			if (next.evidence) s.evidence = next.evidence;
			if (next.applications) s.applications = next.applications;
			if (next.coverage) s.coverage = next.coverage;
		},
	};
	return s;
}

function deps(record: ChatRecord, nodes: GraphNode[], extraction: CoverageEntry[], evidenceStore = memoryEvidenceStore()) {
	return {
		chatStore: { getChat: (id: string) => id === record.id ? record : undefined } as unknown as ChatStore,
		graphStore: { readNodes: () => nodes, readChains: () => [] } as unknown as GraphStore,
		coverage: { read: () => extraction } as unknown as CoverageLedger,
		evidenceStore,
		engine: () => ({ model: { id: "fake" } }) as unknown as PiEngine,
	};
}

test("only his answers and messages after extracted teaching are items, once each", () => {
	const items = eligibleLearnerItems(cuedCheck, fullCoverage(cuedCheck), []);
	assert.deepEqual(items.map((i) => [i.messageId, i.kind]), [["msg_teach_open", "message"], ["msg_teach_answer", "answer"], ["msg_teach_next", "message"]]);
	const answer = items[1]!;
	assert.deepEqual(answer.grade, { correct: true, confidence: 90 });
	assert.equal(answer.callId, "call_rates");
	assert.match(answer.question!, /chain rule multiply/);
	assert.match(answer.answer, /chose B\. The units convert in sequence/);
	assert.match(answer.answer, /seconds cancel/);
	assert.ok(items[2]!.context, "a message carries the tutor's last words as context");

	// Nothing extracted yet: nothing is eligible, not even what precedes all teaching.
	assert.deepEqual(eligibleLearnerItems(cuedCheck, [], []), []);
	// Teaching extracted only up to the question: his opening message has
	// extracted teaching after it; the answer waits for what follows.
	const later = { ...cuedCheck.messages.find((m) => m.id === "msg_teach_prose")!, id: "msg_teach_later", content: [{ type: "text", text: "Now the zero-rate case." }] } as LhMessage;
	const growing = { ...cuedCheck, messages: [...cuedCheck.messages, later] } as ChatRecord;
	assert.deepEqual(eligibleLearnerItems(growing, fullCoverage(cuedCheck), []).map((i) => i.messageId), ["msg_teach_open"]);
	assert.equal(eligibleLearnerItems(growing, fullCoverage(growing), []).length, 3, "once the later teaching is extracted, all are");
	// Judged messages are not judged again.
	const judged = [{ chatId: CHAT, messageId: "msg_teach_open", foldedAt: "x" }, { chatId: "other", messageId: "msg_teach_next", foldedAt: "x" }];
	assert.deepEqual(eligibleLearnerItems(cuedCheck, fullCoverage(cuedCheck), judged).map((i) => i.messageId), ["msg_teach_answer", "msg_teach_next"]);
});

test("the submit seam refuses uncited, unknown, contradictory and duplicate verdicts", () => {
	const items: LearnerItem[] = [
		{ messageId: "a1", messageIndex: 1, kind: "answer", answeredAt: "t", answer: "x", grade: { correct: false } },
		{ messageId: "m2", messageIndex: 2, kind: "message", answeredAt: "t", answer: "y" },
	];
	const ids = new Set(["n_1"]);
	const v = (j: Partial<EvidenceJudgment>): EvidenceJudgment[] => [{ item: "m2", nodeId: "n_1", verdict: "partial", note: "ok", ...j }];
	assert.equal(evidenceProblem(v({}), items, ids), null);
	assert.match(evidenceProblem(v({ item: "zz" }), items, ids)!, /Unknown item/);
	assert.match(evidenceProblem(v({ nodeId: "n_2" }), items, ids)!, /Unknown proposition/);
	assert.match(evidenceProblem(v({ item: "a1", verdict: "demonstrated" }), items, ids)!, /graded incorrect/);
	assert.equal(evidenceProblem(v({ item: "a1", verdict: "misconception" }), items, ids), null);
	assert.match(evidenceProblem(v({ note: "  " }), items, ids)!, /empty/);
	assert.match(evidenceProblem([...v({}), ...v({ verdict: "demonstrated" })], items, ids)!, /judged twice/);
	const prompt = evidencePrompt(items, [node("n_1", "Rates compose")]);
	assert.match(prompt, /- n_1: Rates compose/);
	assert.match(prompt, /\[item a1\][\s\S]*graded INCORRECT/);
});

test("a run records cited verdicts with the grade copied, and covers every item it judged", async () => {
	const nodes = [node("n_compose", "Derivatives compose by multiplication"), node("n_elsewhere", "Unrelated", "m", "chat_other")];
	const d = deps(cuedCheck, nodes, fullCoverage(cuedCheck));
	const seen: { items: string[]; candidates: string[] }[] = [];
	const judge = async ({ items, candidates }: { items: readonly LearnerItem[]; candidates: readonly GraphNode[] }) => {
		seen.push({ items: items.map((i) => i.messageId), candidates: candidates.map((c) => c.id) });
		return [{ item: "msg_teach_answer", nodeId: "n_compose", verdict: "demonstrated" as const, note: "Explained that the units cancel in sequence." }];
	};
	const stats = await runLearnerEvidence({ ...d, judge, now: () => "2025-03-01T00:00:00.000Z" }, CHAT);
	assert.deepEqual(stats, { applications: 0, judged: 3, evidence: 1 });
	assert.deepEqual(seen, [{ items: ["msg_teach_open", "msg_teach_answer", "msg_teach_next"], candidates: ["n_compose"] }]);
	const [row] = d.evidenceStore.evidence;
	assert.equal(row!.messageId, "msg_teach_answer");
	assert.equal(row!.callId, "call_rates");
	assert.deepEqual(row!.grade, { correct: true, confidence: 90 });
	assert.equal(row!.answeredAt, new Date(Date.parse("2025-02-14T10:04:00Z")).toISOString());
	assert.ok(isLearnerEvidence(row));
	assert.equal(d.evidenceStore.coverage.length, 3);

	// Nothing left: no second judgment.
	assert.deepEqual(await runLearnerEvidence({ ...d, judge }, CHAT), { applications: 0, judged: 0, evidence: 0 });
	assert.equal(seen.length, 1);

	// Teaching that yielded no propositions: items are covered without a model call.
	const empty = deps(cuedCheck, [], fullCoverage(cuedCheck));
	assert.equal((await runLearnerEvidence({ ...empty, judge }, CHAT)).judged, 3);
	assert.equal(seen.length, 1);

	// A chat deleted mid-run writes nothing.
	const gone = deps(cuedCheck, nodes, fullCoverage(cuedCheck));
	await runLearnerEvidence({ ...gone, judge, canWrite: () => false }, CHAT);
	assert.equal(gone.evidenceStore.evidence.length + gone.evidenceStore.coverage.length, 0);
});

test("repository applications come from the files a proposition's tutor message cites", () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "lh-apps-"));
	fs.mkdirSync(path.join(root, "clippy_lints", "src"), { recursive: true });
	fs.writeFileSync(path.join(root, "clippy_lints", "src", "lib.rs"), "");
	fs.writeFileSync(path.join(root, "README.md"), "");
	const sub = path.join(root, "clippy_lints");
	const isFile = (p: string) => fs.existsSync(p) && fs.statSync(p).isFile();

	assert.deepEqual(fileCitations("See `src/lib.rs:42`, where `register_lint_passes` adds them. Also ../README.md and /etc/passwd and src/missing.rs.", sub, isFile),
		[{ absolute: path.join(sub, "src", "lib.rs"), line: 42, symbol: "register_lint_passes" }]);

	const text = "Late passes are registered in `src/lib.rs:42` inside `register_lint_passes`.";
	const record = {
		id: "chat_repo", title: "t", createdAt: "x", updatedAt: "x", version: 2,
		messages: [
			{ id: "m_marker", role: "custom", customType: "repo-context", content: "", display: true, timestamp: 1,
				details: { root: sub, takenAt: "x", git: { root, head: { sha: "abc123", subject: "s" }, changes: [], moreChanges: 0 } } },
			{ id: "m_teach", role: "assistant", content: [{ type: "text", text }], api: "x", provider: "x", model: "x", stopReason: "stop", timestamp: 2,
				usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } },
		],
	} as unknown as ChatRecord;
	const nodes = [node("n_late", "Late passes are registered once", "m_teach", "chat_repo")];
	let n = 0;
	const apps = locateApplications(record, nodes, [], isFile, "now", () => `app_${++n}`);
	assert.deepEqual(apps, [{ id: "app_1", nodeId: "n_late", repo: root, path: path.join("clippy_lints", "src", "lib.rs"), line: 42, symbol: "register_lint_passes", commit: "abc123", chatId: "chat_repo", messageId: "m_teach", createdAt: "now" }]);
	assert.deepEqual(locateApplications(record, nodes, apps, isFile, "now", () => "dup"), [], "already recorded");
	assert.deepEqual(locateApplications({ ...record, messages: record.messages.slice(1) }, nodes, [], isFile, "now", () => "x"), [], "no repository");
	fs.rmSync(root, { recursive: true, force: true });
});

test("understanding is the latest cited verdict; misconceptions are listed first for the prober", () => {
	const ev = (id: string, nodeId: string, verdict: LearnerEvidence["verdict"], answeredAt: string, note = id): LearnerEvidence =>
		({ id, nodeId, verdict, chatId: CHAT, messageId: id, note, answeredAt, createdAt: answeredAt });
	const evidence = [ev("e2", "n_a", "demonstrated", "2025-02-02", "Now explains it."), ev("e1", "n_a", "misconception", "2025-01-01"), ev("e3", "n_b", "misconception", "2025-01-05", "Thinks rates add.")];
	const by = understandingByNode(evidence);
	assert.equal(by.n_a!.status, "demonstrated");
	assert.deepEqual(by.n_a!.counts, { demonstrated: 1, partial: 0, misconception: 1 });
	assert.equal(by.n_a!.evidence[0]!.id, "e2");
	const apps: RepoApplication[] = [{ id: "a", nodeId: "n_c", repo: "/r", path: "src/x.rs", line: 3, chatId: CHAT, messageId: "m", createdAt: "t" }];
	const nodes = [{ id: "n_a", name: "Alpha" }, { id: "n_b", name: "Beta" }, { id: "n_c", name: "Gamma" }];
	const text = formatUnderstanding(nodes, [...evidence, ev("e9", "n_dead", "demonstrated", "2025-03-03")], apps);
	assert.deepEqual(text.split("\n").slice(1), [
		"- [misconception (1 misconception)] Beta — latest: Thinks rates add.",
		"- [demonstrated (1 demonstrated, 1 misconception)] Alpha — latest: Now explains it.",
		"- [unassessed] Gamma — in code: src/x.rs:3",
	]);
	assert.match(formatUnderstanding(nodes, evidence, apps, "zeta"), /No recorded understanding matches/);

	const store = memoryEvidenceStore();
	store.evidence = evidence;
	const graphStore = { readNodes: () => [node("n_a", "Alpha")], readChains: () => [] } as unknown as GraphStore;
	assert.deepEqual(Object.keys(learnerUnderstanding({ graphStore, evidenceStore: store }).understanding), ["n_a"], "deleted propositions drop out");
	const tools = proberGraphTools({ chatStore: {} as ChatStore, graphStore, evidenceStore: store });
	assert.ok("learner_understanding" in tools);
	assert.ok(!("learner_understanding" in proberGraphTools({ chatStore: {} as ChatStore, graphStore })));
});

test("deleting a chat or a proposition drops the evidence that cites it", () => {
	const store = memoryEvidenceStore();
	const row = (id: string, chatId: string, nodeId: string): LearnerEvidence => ({ id, nodeId, verdict: "partial", chatId, messageId: "m", note: "n", answeredAt: "t", createdAt: "t" });
	store.evidence = [row("1", "c1", "n1"), row("2", "c2", "n1"), row("3", "c2", "n2")];
	store.applications = [{ id: "a", nodeId: "n2", repo: "/r", path: "p", chatId: "c1", messageId: "m", createdAt: "t" }];
	store.coverage = [{ chatId: "c1", messageId: "m", foldedAt: "t" }, { chatId: "c2", messageId: "m", foldedAt: "t" }];
	forgetEvidenceOfChats(store, new Set(["c1"]));
	assert.deepEqual(store.evidence.map((r) => r.id), ["2", "3"]);
	assert.equal(store.applications.length, 0);
	assert.deepEqual(store.coverage.map((r) => r.chatId), ["c2"]);
	forgetEvidenceOfNode(store, "n1");
	assert.deepEqual(store.evidence.map((r) => r.id), ["3"]);
	assert.equal(isLearnerEvidence({ ...row("x", "c", "n"), verdict: "learned" }), false, "only the three verdicts are valid");
});

test("the node card shows his latest verdict with its evidence, and where it lives in his code", async () => {
	const { createElement } = await import("react");
	const { renderToStaticMarkup } = await import("react-dom/server");
	const { NodeUnderstandingSection } = await import("../components/node-understanding.tsx");
	const understanding = understandingByNode([{ id: "e1", nodeId: "n", verdict: "misconception", chatId: "c1", messageId: "m", note: "Thinks QualType owns the Type.", answeredAt: "t", createdAt: "t" }]).n;
	const html = renderToStaticMarkup(createElement(NodeUnderstandingSection, {
		understanding, applications: [{ id: "a", nodeId: "n", repo: "/llvm", path: "clang/include/clang/AST/Type.h", line: 736, symbol: "QualType", chatId: "c1", messageId: "m", createdAt: "t" }],
		sessionName: () => "QualType lesson",
	}));
	assert.match(html, /Misconception/);
	assert.match(html, /Thinks QualType owns the Type\./);
	assert.match(html, /href="\/chat\/c1"[^>]*>QualType lesson/);
	assert.match(html, /clang\/include\/clang\/AST\/Type\.h:736 \(QualType\)/);
	assert.equal(renderToStaticMarkup(createElement(NodeUnderstandingSection, {})), "");
});
