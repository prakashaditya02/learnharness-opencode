"use client";

import Link from "next/link";
import { cn } from "@/lib/utils";
import { formatApplication, type NodeUnderstanding, type RepoApplication } from "@/src/core";

/** GET /api/graph/understanding. */
export interface UnderstandingView {
	understanding: Record<string, NodeUnderstanding>;
	applications: Record<string, RepoApplication[]>;
}

const LABEL = { demonstrated: "Demonstrated", partial: "Partly shown", misconception: "Misconception" } as const;
const TONE = {
	demonstrated: "text-success",
	partial: "text-warning",
	misconception: "text-error",
} as const;
const EVIDENCE_SHOWN = 3;
const PLACES_SHOWN = 4;

/** The node card's learner section: his latest verdict with the evidence it
 *  cites, and where the proposition lives in his code. Renders nothing for
 *  an unassessed proposition with no recorded location. */
export function NodeUnderstandingSection({ understanding, applications, sessionName }: {
	understanding?: NodeUnderstanding;
	applications?: RepoApplication[];
	sessionName?: (chatId: string) => string | undefined;
}) {
	if (!understanding && !applications?.length) return null;
	return (
		<div className="mt-3 flex flex-col gap-2" data-testid="node-understanding">
			{understanding && (
				<div className="flex flex-col gap-1">
					<div className="text-xs text-muted-foreground">
						What you&apos;ve shown:{" "}
						<span className={cn("font-medium", TONE[understanding.status])} data-testid="node-understanding-status">{LABEL[understanding.status]}</span>
						{understanding.evidence.length > 1 && <span> ({understanding.evidence.length} answers)</span>}
					</div>
					<ul className="flex flex-col gap-1">
						{understanding.evidence.slice(0, EVIDENCE_SHOWN).map((row) => (
							<li key={row.id} className="text-xs leading-relaxed">
								<span className={cn("mr-1", TONE[row.verdict])}>●</span>
								{row.note}
								<Link
									href={`/chat/${encodeURIComponent(row.chatId)}`}
									scroll={false}
									className="ml-1 text-muted-foreground underline-offset-2 hover:underline"
								>
									{sessionName?.(row.chatId) ?? "session"}
								</Link>
							</li>
						))}
					</ul>
				</div>
			)}
			{applications?.length ? (
				<div className="flex flex-col gap-1">
					<div className="text-xs text-muted-foreground">In your code</div>
					<ul className="flex flex-col gap-0.5">
						{applications.slice(0, PLACES_SHOWN).map((app) => (
							<li key={app.id} className="truncate font-mono text-[11px]" title={`${app.repo}/${formatApplication(app)}`}>
								{formatApplication(app)}
							</li>
						))}
					</ul>
				</div>
			) : null}
		</div>
	);
}
