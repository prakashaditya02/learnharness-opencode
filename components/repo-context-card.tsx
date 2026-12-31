"use client";

import { useState } from "react";
import { ChevronRightIcon } from "lucide-react";
import { cn } from "@/lib/utils";
import { engineeringReturnCommand, formatEngineeringContext, formatRepoSnapshot, type RepoContextDetails } from "@/src/core";

/** The repo-context marker: the repository attached when the session
 *  started. Collapsed by default; expanded, it shows the same snapshot text
 *  the model reads. */
export function RepoContextCard({ data }: { data: RepoContextDetails }) {
	const [open, setOpen] = useState(false);
	const [copied, setCopied] = useState(false);
	const engineering = data?.engineering;
	const back = engineering ? engineeringReturnCommand(engineering) : undefined;
	const name = data?.root?.split(/[\\/]/).filter(Boolean).at(-1) ?? data?.root ?? "";
	const git = data?.git;
	const summary = git
		? [git.branch ?? "detached HEAD", git.changes.length + git.moreChanges > 0 ? `${git.changes.length + git.moreChanges} changed` : "clean"].join(" · ")
		: "not a git repository";
	return (
		<div data-testid="repo-context-card">
			<button
				type="button"
				data-testid="repo-context-toggle"
				onClick={() => setOpen((v) => !v)}
				className="flex w-full cursor-pointer items-center gap-2 rounded-lg border border-dashed border-border/70 px-3 py-2 text-left text-xs text-muted-foreground transition-colors hover:text-foreground"
			>
				<ChevronRightIcon aria-hidden="true" className={cn("size-3.5 shrink-0 transition-transform", open && "rotate-90")} />
				<span className="font-medium">Repository</span>
				<span className="min-w-0 flex-1 truncate">{name} · {summary}</span>
			</button>
			{back && (
				<div data-testid="repo-context-back" className="mt-1 flex flex-wrap items-center gap-2 px-3 text-xs text-muted-foreground">
					<span className="font-medium">Back to engineering</span>
					{engineering?.title && <span className="truncate">{engineering.title}</span>}
					<code className="min-w-0 truncate rounded bg-muted px-1.5 py-0.5 font-mono text-[11px] text-foreground/80" title={back}>{back}</code>
					<button
						type="button"
						data-testid="repo-context-back-copy"
						onClick={() => { void navigator.clipboard?.writeText(back).then(() => { setCopied(true); setTimeout(() => setCopied(false), 1500); }, () => {}); }}
						className="cursor-pointer rounded px-1.5 py-0.5 transition-colors hover:text-foreground"
					>
						{copied ? "Copied" : "Copy"}
					</button>
				</div>
			)}
			{open && data && (
				<pre data-testid="repo-context-body" className="mt-1 overflow-x-auto whitespace-pre-wrap rounded-lg border border-dashed border-border/70 px-4 py-3 font-mono text-[11px] leading-relaxed text-muted-foreground">
					{formatRepoSnapshot(data)}{engineering ? `\n${formatEngineeringContext(engineering)}` : ""}
				</pre>
			)}
		</div>
	);
}
