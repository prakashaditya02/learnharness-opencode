#!/usr/bin/env node
// The `/learn` hand-off: an OpenCode engineering agent runs this once to open
// a LearnHarness teach session grounded in its folder and work. Input arrives
// on stdin so the learner's words never pass through shell quoting:
//
//   node learnharness-learn.mjs --session "$OPENCODE_SESSION_ID" --dir "$PWD" <<'LEARNHARNESS'
//   concept: QualType
//   ---
//   <3–6 line summary of the engineering work>
//   LEARNHARNESS
//
// LEARNHARNESS_URL overrides http://localhost:3000. --no-open skips the browser.
import { spawn } from "node:child_process";
import { pathToFileURL } from "node:url";

export function parseHandoff(text) {
	const lines = text.replace(/\r\n/g, "\n").split("\n");
	const first = lines.findIndex((line) => line.trim() !== "");
	const match = first === -1 ? null : /^concept:\s*(.*)$/i.exec(lines[first].trim());
	if (!match || !match[1].trim()) throw new Error("stdin must start with a line \"concept: <what to learn>\"");
	const rest = lines.slice(first + 1);
	const separator = rest.findIndex((line) => line.trim() === "---");
	const summary = (separator === -1 ? rest : rest.slice(separator + 1)).join("\n").trim();
	if (!summary) throw new Error("stdin must include a summary of the engineering work after a \"---\" line");
	return { concept: match[1].trim(), summary };
}

export function parseArguments(argv) {
	const options = { open: true };
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg === "--no-open") options.open = false;
		else if (arg === "--session" || arg === "--dir") {
			const value = argv[++i];
			if (value === undefined) throw new Error(`${arg} needs a value`);
			options[arg.slice(2)] = value;
		} else throw new Error(`unknown argument ${arg}`);
	}
	if (!options.session) throw new Error("--session is empty: run this from an OpenCode session (it passes $OPENCODE_SESSION_ID)");
	if (!options.dir) throw new Error("--dir is required");
	return options;
}

function openInBrowser(url) {
	const [command, args] = process.platform === "darwin" ? ["open", [url]]
		: process.platform === "win32" ? ["cmd", ["/c", "start", "", url]]
		: ["xdg-open", [url]];
	try { spawn(command, args, { detached: true, stdio: "ignore" }).on("error", () => {}).unref(); }
	catch { /* the printed link still works */ }
}

export async function handoff({ session, dir, concept, summary, base = process.env.LEARNHARNESS_URL || "http://localhost:3000", fetchLike = fetch }) {
	const origin = base.replace(/\/+$/, "");
	let response;
	try {
		response = await fetchLike(`${origin}/api/chats`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ title: concept, repo: { path: dir }, engineering: { opencodeSessionId: session, summary } }),
		});
	} catch {
		throw new Error(`LearnHarness is not reachable at ${origin}. Start it (npm run dev or npm start), or set LEARNHARNESS_URL.`);
	}
	const body = await response.json().catch(() => ({}));
	if (!response.ok || typeof body.id !== "string") {
		throw new Error(`LearnHarness refused the session: ${typeof body.error === "string" ? body.error : `HTTP ${response.status}`}`);
	}
	return `${origin}/chat/${encodeURIComponent(body.id)}?draft=${encodeURIComponent(concept)}`;
}

async function readStdin() {
	const chunks = [];
	for await (const chunk of process.stdin) chunks.push(chunk);
	return Buffer.concat(chunks).toString("utf8");
}

async function main() {
	try {
		const options = parseArguments(process.argv.slice(2));
		const { concept, summary } = parseHandoff(await readStdin());
		const url = await handoff({ session: options.session, dir: options.dir, concept, summary });
		if (options.open) openInBrowser(url);
		console.log(`LearnHarness session: ${url}`);
	} catch (error) {
		console.error(`learnharness-learn: ${error instanceof Error ? error.message : String(error)}`);
		process.exitCode = 1;
	}
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
