"use client";

import { useEffect, useState } from "react";
import { FolderGit2Icon } from "lucide-react";
import { REPO_TASK_MAX_LENGTH } from "@/src/core";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

export interface DraftRepo {
	path: string;
	task?: string;
}

/** The draft's optional repository (teach and practice). The server checks
 *  the folder when the session is created; its refusal arrives as `error`. */
export function RepoAttachControl({ value, onChange, disabled, error }: {
	value: DraftRepo | null;
	onChange: (next: DraftRepo | null) => void;
	disabled?: boolean;
	error?: string | null;
}) {
	const [editing, setEditing] = useState(false);
	const [path, setPath] = useState(value?.path ?? "");
	const [task, setTask] = useState(value?.task ?? "");
	// A refused folder reopens the form with the reason.
	useEffect(() => { if (error) setEditing(true); }, [error]);
	const open = editing;
	const name = value?.path.split(/[\\/]/).filter(Boolean).at(-1) ?? value?.path;
	const attach = () => {
		if (!path.trim()) return;
		onChange({ path: path.trim(), ...(task.trim() ? { task: task.trim() } : {}) });
		setEditing(false);
	};
	return (
		<div className="flex w-full flex-col gap-2">
			<div className="flex items-center gap-1.5">
				<button
					type="button"
					data-testid="repo-attach-chip"
					disabled={disabled}
					onClick={() => { setPath(value?.path ?? path); setTask(value?.task ?? task); setEditing((v) => !v); }}
					className={
						"flex cursor-pointer items-center gap-1.5 rounded-full border px-3 py-1.5 font-ui text-xs transition-colors " +
						(value
							? "border-border bg-card text-foreground hover:bg-accent"
							: "border-dashed border-border/80 bg-transparent text-muted-foreground hover:bg-accent hover:text-foreground")
					}
				>
					<FolderGit2Icon aria-hidden="true" className="size-3.5 text-muted-foreground" />
					{value ? <span className="max-w-[16rem] truncate" title={value.path}>{name}</span> : "Repository"}
				</button>
				{value && (
					<button
						type="button"
						data-testid="repo-attach-clear"
						disabled={disabled}
						onClick={() => { onChange(null); setEditing(false); }}
						className="cursor-pointer rounded-full px-2 py-1 font-ui text-xs text-muted-foreground transition-colors hover:text-foreground"
					>
						Clear
					</button>
				)}
			</div>
			{open && (
				<form
					data-testid="repo-attach-form"
					className="flex w-full flex-col gap-2 rounded-lg border border-border bg-card p-3"
					onSubmit={(event) => { event.preventDefault(); attach(); }}
				>
					<Input
						data-testid="repo-attach-path"
						aria-label="Repository folder"
						placeholder="Repository folder, e.g. ~/oss/llvm-project/clang"
						value={path}
						onChange={(event) => setPath(event.target.value)}
						disabled={disabled}
						autoFocus
					/>
					<Input
						data-testid="repo-attach-task"
						aria-label="What are you working on?"
						placeholder="What are you working on? (optional)"
						value={task}
						maxLength={REPO_TASK_MAX_LENGTH}
						onChange={(event) => setTask(event.target.value)}
						disabled={disabled}
					/>
					{error && <p role="alert" data-testid="repo-attach-error" className="text-xs text-destructive">{error}</p>}
					<div className="flex items-center gap-2">
						<Button type="submit" size="xs" disabled={disabled || !path.trim()} data-testid="repo-attach-save">Attach</Button>
						<Button type="button" size="xs" variant="ghost" disabled={disabled} onClick={() => setEditing(false)}>Cancel</Button>
						<span className="text-xs text-muted-foreground">The tutor reads files here and connects what you learn to this code. Read-only.</span>
					</div>
				</form>
			)}
		</div>
	);
}
