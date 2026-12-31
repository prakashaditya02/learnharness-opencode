import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { PATHS } from "../../config.ts";

/** The global OpenCode `/learn` command: the engineering agent summarizes its
 *  work and runs the hand-off script, which opens a LearnHarness session.
 *  Written only when the learner asks (Settings → OpenCode). */

export type LearnCommandState = "missing" | "installed" | "differs";

export function learnCommandFile(): string {
	const config = process.env.XDG_CONFIG_HOME?.trim() || join(/* turbopackIgnore: true */ homedir(), ".config");
	return join(/* turbopackIgnore: true */ config, "opencode", "commands", "learn.md");
}

function shellQuote(value: string): string {
	return /^[\w@%+=:,./-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`;
}

export function learnCommandContent(root = PATHS.root): string {
	const script = shellQuote(join(/* turbopackIgnore: true */ root, "scripts", "learnharness-learn.mjs"));
	return `---
description: Learn a concept in LearnHarness, grounded in this session's work
---
Hand off to LearnHarness so I can learn: $ARGUMENTS

Do exactly this, then stop:
1. Write a 3–6 line summary of the engineering work in this session so far: the goal, what has been done, the files and symbols involved, and where "$ARGUMENTS" comes up. Plain facts only; never include secrets, credentials or tokens.
2. Run this single shell command, replacing SUMMARY with your summary:
\`\`\`
node ${script} --session "$OPENCODE_SESSION_ID" --dir "$PWD" <<'LEARNHARNESS'
concept: $ARGUMENTS
---
SUMMARY
LEARNHARNESS
\`\`\`
3. Reply with only the link it prints. Do not teach the concept yourself.
`;
}

export function learnCommandState(file = learnCommandFile(), content = learnCommandContent()): LearnCommandState {
	if (!existsSync(/* turbopackIgnore: true */ file)) return "missing";
	return readFileSync(/* turbopackIgnore: true */ file, "utf8") === content ? "installed" : "differs";
}

/** A differing file (an older version, or the learner's own) is replaced only with `replace`. */
export function installLearnCommand(replace: boolean, file = learnCommandFile(), content = learnCommandContent()): LearnCommandState | "refused" {
	const state = learnCommandState(file, content);
	if (state === "installed") return state;
	if (state === "differs" && !replace) return "refused";
	mkdirSync(dirname(/* turbopackIgnore: true */ file), { recursive: true });
	writeFileSync(/* turbopackIgnore: true */ file, content, { mode: 0o600 });
	return "installed";
}
