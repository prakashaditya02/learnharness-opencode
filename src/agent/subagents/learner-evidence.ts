/**
 * The learner-evidence judge: one submit call over a batch of the learner's
 * answers and messages, against the propositions the session taught.
 * Runs on the extractor's model (the cheap slot). It never sees the tutor's
 * explanations beyond a short context line per message, and every verdict
 * must cite one of his items (core/learner-evidence.ts evidenceProblem).
 */
import { Type, type Static } from "typebox";
import type { PiEngine } from "../models.ts";
import type { GraphNode } from "../../core/contracts/graph.ts";
import { EVIDENCE_VERDICTS } from "../../core/contracts/evidence.ts";
import {
	evidenceProblem, NOTE_MAX_CHARS, renderCandidates, renderItems,
	type EvidenceJudgment, type LearnerItem,
} from "../../core/learner-evidence.ts";
import { runSubmitAgent } from "./submit-agent.ts";

export const EVIDENCE_INSTRUCTIONS = `You record what a learner has shown he understands, from his own words only.

You get a batch of ITEMS — his answers to the tutor's questions (with the question, and the grade recorded when he answered) and his own messages — and the PROPOSITIONS his tutoring session covered (true statements, by id).

For each item, decide which propositions, if any, the item itself is evidence about, and give one verdict per (item, proposition):
- demonstrated: his answer correctly states, applies, or reasons from the proposition, in a way that shows he understands it rather than recognizes words. A correct multiple-choice pick shows it only when his reasoning or high confidence backs it.
- partial: right direction but incomplete, imprecise, hedged, or a correct pick with low confidence or no reasoning.
- misconception: he states or relies on a belief that contradicts the proposition. The note states the belief he holds.

Rules:
- Evidence comes from what HE said or chose. The context line and the question are there to understand him; they are never evidence. "ok", "thanks", "got it", "makes sense", and questions he asks show nothing — skip them.
- An answer graded INCORRECT is never "demonstrated".
- Only cite propositions his item is actually about. Most items are about one or two, many about none. Leave an item out entirely when it shows nothing.
- The note is one or two plain sentences (at most ${NOTE_MAX_CHARS} characters): what he showed, or the wrong belief.

Call submit_evidence exactly once with all your verdicts (an empty list is a valid answer).`;

const schema = Type.Object({
	evidence: Type.Array(Type.Object({
		item: Type.String({ minLength: 1, description: "The item id exactly as listed" }),
		nodeId: Type.String({ minLength: 1, description: "The proposition id exactly as listed" }),
		verdict: Type.Union(EVIDENCE_VERDICTS.map((v) => Type.Literal(v))),
		note: Type.String({ description: "What he showed, or the belief he holds" }),
	}, { additionalProperties: false })),
}, { additionalProperties: false });

export function evidencePrompt(items: readonly LearnerItem[], candidates: readonly GraphNode[]): string {
	return `PROPOSITIONS\n${renderCandidates(candidates)}\n\nITEMS\n${renderItems(items)}`;
}

export function runEvidenceJudge(opts: {
	chatId: string;
	engine: PiEngine | undefined;
	items: readonly LearnerItem[];
	candidates: readonly GraphNode[];
	signal?: AbortSignal;
}): Promise<EvidenceJudgment[]> {
	const ids = new Set(opts.candidates.map((node) => node.id));
	return runSubmitAgent<EvidenceJudgment[]>({
		role: "extractor",
		chatId: opts.chatId,
		toolName: "submit_evidence",
		toolDescription: "Submit the evidence verdicts for this batch.",
		parameters: schema,
		fill: (input: Static<typeof schema>) => input.evidence ?? [],
		validate: (judgments) => evidenceProblem(judgments, opts.items, ids),
		systemPrompt: EVIDENCE_INSTRUCTIONS,
		prompt: evidencePrompt(opts.items, opts.candidates),
		engine: opts.engine,
		signal: opts.signal,
		onStep: () => {},
		neverSubmitted: "the evidence judge never submitted",
		maxTurns: 4,
	});
}
