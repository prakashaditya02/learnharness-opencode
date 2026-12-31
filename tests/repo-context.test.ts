// Repository context: validation, git snapshot, file-tool roots, agent
// wiring (tools + prompt gating), the marker, and POST /api/chats.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { createFauxCore, fauxAssistantMessage, fauxText, fauxToolCall, type FauxResponseStep, type TranscriptContext } from "@earendil-works/pi-ai";
import type { PiEngine } from "../src/agent/models.ts";

// Storage/auth/home seams BEFORE importing anything that reads config.
const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "lh-repo-context-")));
// Replacing process.env does not change the real environment, so os.homedir()
// stays the real home: fixtures live outside it and use absolute paths.
const home = path.join(scratch, "home");
const realHome = os.homedir();
const originalEnv = process.env;
fs.mkdirSync(home);
fs.writeFileSync(path.join(scratch, "auth.json"), "{}");
process.env = {
	...(originalEnv.NODE_TEST_CONTEXT ? { NODE_TEST_CONTEXT: originalEnv.NODE_TEST_CONTEXT } : {}),
	...(originalEnv.NODE_OPTIONS ? { NODE_OPTIONS: originalEnv.NODE_OPTIONS } : {}),
	...(originalEnv.PATH ? { PATH: originalEnv.PATH } : {}),
	NODE_ENV: "test",
	HOME: home,
	LH_DATA_DIR: path.join(scratch, "data"),
	LH_AUTH_FILE: path.join(scratch, "auth.json"),
};
after(() => {
	process.env = originalEnv;
	fs.rmSync(scratch, { recursive: true, force: true });
});

const { checkRepoRoot, parsePorcelain, repoSnapshot, createRepoStatusTool } = await import("../src/agent/tools/repo.ts");
const { resolveSourcePath, sourceSearchRoots, withSourceBase } = await import("../src/agent/tools/fs-shared.ts");
const { formatRepoSnapshot } = await import("../src/core/contracts/repo.ts");
const { newRepoContextMessage, nativeInputCause, toLlmMessages } = await import("../src/core/native-messages.ts");
const { projectView } = await import("../src/core/view.ts");
const { createTeacherAgent, createProberAgent, createPracticeAgent, composeInstructions } = await import("../src/agent/teacher-agent.ts");
const { prepareRepoAttachment } = await import("../src/server/repo-context.ts");
const { POST } = await import("../app/api/chats/route.ts");
const { chatStore } = await import("../src/store/chats.ts");

function git(cwd: string, ...args: string[]) {
	execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "init.defaultBranch=main", "-c", "commit.gpgsign=false", ...args], { cwd, stdio: "pipe" });
}

// A monorepo with a `clang/` subfolder, one commit, an edit, a rename and an untracked file.
const repo = path.join(home, "oss", "llvm");
const sub = path.join(repo, "clang");
fs.mkdirSync(path.join(sub, "include"), { recursive: true });
fs.writeFileSync(path.join(sub, "include", "Type.h"), "class QualType {\n  uintptr_t Value;\n};\n");
fs.writeFileSync(path.join(repo, "README.md"), "LLVM\n");
fs.writeFileSync(path.join(repo, "old.txt"), "x\n");
git(repo, "init", "-q");
git(repo, "add", ".");
git(repo, "commit", "-q", "-m", "Initial import");
fs.appendFileSync(path.join(sub, "include", "Type.h"), "// edited\n");
git(repo, "mv", "old.txt", "new.txt");
fs.writeFileSync(path.join(sub, "notes.md"), "todo\n");
const plain = path.join(home, "notes");
fs.mkdirSync(plain);
fs.writeFileSync(path.join(plain, "a.md"), "plain folder\n");

test("porcelain parsing keeps statuses and skips the original path of renames", () => {
	assert.deepEqual(parsePorcelain(" M a.c\0R  new.txt\0old.txt\0?? b/\0"), [
		{ status: " M", path: "a.c" }, { status: "R ", path: "new.txt" }, { status: "??", path: "b/" },
	]);
});

test("a subfolder snapshot keeps the picked root and reports the enclosing repository", async () => {
	const snapshot = await repoSnapshot({ root: sub, task: "Fix a QualType bug" });
	assert.equal(snapshot.root, sub);
	assert.equal(snapshot.task, "Fix a QualType bug");
	assert.equal(snapshot.git?.root, repo);
	assert.equal(snapshot.git?.branch, "main");
	assert.equal(snapshot.git?.head?.subject, "Initial import");
	assert.match(snapshot.git!.head!.sha, /^[0-9a-f]{7,}$/);
	assert.deepEqual(snapshot.git?.changes.map((change) => `${change.status} ${change.path}`).sort(),
		["  M clang/include/Type.h".slice(1), "?? clang/notes.md", "R  new.txt"].sort());
	assert.equal(snapshot.git?.moreChanges, 0);
	assert.equal(snapshot.git?.recent, undefined);
	const text = formatRepoSnapshot(snapshot);
	assert.match(text, new RegExp(`- Root: ${sub}`));
	assert.match(text, new RegExp(`- Git repository: ${repo}`));
	assert.match(text, /- Branch: main/);
	assert.match(text, /- Task: Fix a QualType bug/);
});

test("a folder outside git has no git fields", async () => {
	const snapshot = await repoSnapshot({ root: plain });
	assert.equal(snapshot.git, undefined);
	assert.match(formatRepoSnapshot(snapshot), /- Git: not a git repository/);
});

test("repo_status reports the current state with recent commits", async () => {
	const tool = createRepoStatusTool({ root: sub });
	const result = await tool.execute("call", {});
	const text = (result.content[0] as { text: string }).text;
	assert.match(text, /- Recent commits:\n {2}[0-9a-f]+ Initial import/);
	assert.match(text, /\?\? clang\/notes\.md/);
});

test("the root must be an absolute, existing, non-sensitive folder", () => {
	assert.equal(checkRepoRoot("~"), fs.realpathSync(realHome));
	assert.equal(checkRepoRoot(` ${sub} `), sub);
	assert.throws(() => checkRepoRoot("oss/llvm"), /absolute path/);
	assert.throws(() => checkRepoRoot(path.join(home, "missing")), /does not exist/);
	assert.throws(() => checkRepoRoot(path.join(repo, "README.md")), /not a folder/);
	assert.throws(() => checkRepoRoot("~/.ssh"), /protected location/);
});

test("inside a session repository, relative and absent paths resolve against its root", () => {
	assert.equal(resolveSourcePath("include/Type.h"), path.join(fs.realpathSync(realHome), "include", "Type.h"));
	withSourceBase(sub, () => {
		assert.equal(resolveSourcePath("include/Type.h"), path.join(sub, "include", "Type.h"));
		assert.equal(resolveSourcePath(), sub);
		assert.equal(resolveSourcePath("~"), fs.realpathSync(realHome), "~ keeps its home meaning");
		assert.equal(resolveSourcePath(path.join(plain, "a.md")), path.join(plain, "a.md"), "absolute paths elsewhere stay readable");
		assert.deepEqual(sourceSearchRoots(undefined, { restricted: true, folders: [home], unavailable: [] }).roots, [sub],
			"a search without a path starts at the repository even when File access is restricted");
		assert.throws(() => resolveSourcePath("~/.ssh"), /protected location/);
	});
});

function scripted(steps: FauxResponseStep[]) {
	const faux = createFauxCore({ tokenSize: { min: 64, max: 64 } });
	faux.setResponses(steps);
	const requests: TranscriptContext[] = [];
	const engine: PiEngine = {
		model: faux.getModel(),
		streamFn: (model, context, options) => {
			requests.push(structuredClone(context));
			return faux.streamSimple(model, context, options);
		},
	};
	return { engine, requests };
}

const forbidden = () => { throw new Error("unexpected job dispatch or handoff"); };
const proberContext = { chatId: "repo-prober", chatStore: { getChat: () => null }, jobStore: new Proxy({}, { get: forbidden }), spawn: forbidden, deliver: forbidden } as never;

test("only sessions with a repository get repo_status and the repository prompt", () => {
	const { engine } = scripted([]);
	const attachment = { root: sub };
	const names = (agent: { state: { tools: { name: string }[] } }) => agent.state.tools.map((tool) => tool.name);
	const prober = createProberAgent(proberContext, { engine, repo: attachment });
	assert.ok(names(prober).includes("repo_status"));
	assert.match(prober.state.systemPrompt, /## Learner's repository/);
	const practice = createPracticeAgent({ chatId: "repo-practice", chatStore: { getChat: () => null } } as never, { engine, repo: attachment });
	for (const tool of ["read", "ls", "find", "grep", "repo_status"]) assert.ok(names(practice).includes(tool), `practice has ${tool}`);
	assert.match(practice.state.systemPrompt, /## Learner's repository/);

	const bare = createPracticeAgent({ chatId: "plain-practice", chatStore: { getChat: () => null } } as never, { engine });
	assert.ok(!names(bare).includes("repo_status"), "practice without a repository is unchanged");
	assert.doesNotMatch(bare.state.systemPrompt, /Learner's repository/);
	assert.doesNotMatch(createProberAgent(proberContext, { engine }).state.systemPrompt, /Learner's repository/);
	assert.doesNotMatch(composeInstructions("teacher"), /Learner's repository/);
	assert.match(composeInstructions("teacher", undefined, false, true), /Learner's repository/);
});

test("a tutor turn reads a repository-relative path through the real registry", async () => {
	const { engine, requests } = scripted([
		fauxAssistantMessage([fauxToolCall("read", { path: "include/Type.h" }, { id: "rel-read" })], { stopReason: "toolUse" }),
		fauxAssistantMessage([fauxText("QualType holds a tagged pointer.")]),
	]);
	const agent = createProberAgent(proberContext, { engine, repo: { root: sub } });
	await agent.prompt("Show me QualType.");
	const result = requests[1]!.messages.find((message) => message.role === "toolResult" && message.toolCallId === "rel-read");
	assert.ok(result && result.role === "toolResult");
	assert.equal(result.isError, false);
	assert.match((result.content[0] as { text: string }).text, /class QualType/);
	assert.equal(createTeacherAgent(undefined, { engine }).state.tools.some((tool) => tool.name === "repo_status"), false);
});

test("the marker reaches the model as session context, renders as a card, and is not learner input", async () => {
	const snapshot = await repoSnapshot({ root: plain, task: "Write notes" });
	const marker = newRepoContextMessage(snapshot);
	assert.equal(marker.customType, "repo-context");
	assert.match(marker.content, /^\[Session context\] — the learner's repository/);
	assert.deepEqual(marker.details, snapshot);
	const wire = toLlmMessages([marker, { id: "u1", role: "user", content: "hi", timestamp: 1 } as never]);
	assert.equal(wire[0]!.role, "user");
	assert.match(JSON.stringify(wire[0]), /Write notes/);
	assert.equal(nativeInputCause(marker as never, []), "neutral");
	const view = projectView([marker]);
	assert.equal((view[0]!.parts[0] as { type: string }).type, "data-repo-context");
});

test("attachment parsing rejects malformed bodies with a reason", async () => {
	assert.deepEqual(await prepareRepoAttachment("x"), { ok: false, error: "repo must be an object with a path" });
	assert.equal((await prepareRepoAttachment({ path: "" })).ok, false);
	assert.match((await prepareRepoAttachment({ path: sub, branch: "x" }) as { error: string }).error, /unknown repo field "branch"/);
	assert.match((await prepareRepoAttachment({ path: sub, task: 3 }) as { error: string }).error, /repo.task must be a string/);
	const ok = await prepareRepoAttachment({ path: sub, task: "  Learn QualType  " });
	assert.ok(ok.ok);
	assert.deepEqual(ok.repo, { root: sub, task: "Learn QualType" });
});

function post(body: unknown) {
	return POST(new Request("http://localhost:3000/api/chats", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }));
}

test("POST /api/chats attaches the repository and seeds the marker; a bad folder creates nothing", async () => {
	const before = chatStore.listChats().length;
	const refused = await post({ title: "QualType", repo: { path: "relative/path" } });
	assert.equal(refused.status, 400);
	assert.equal((await refused.json() as { code: string }).code, "repo-invalid");
	const plugin = await post({ title: "x", kind: "someplugin:kind", repo: { path: sub } });
	assert.equal(plugin.status, 400);
	assert.equal(chatStore.listChats().length, before, "refusals leave no empty session behind");

	const created = await post({ title: "QualType", repo: { path: sub, task: "Learn QualType" } });
	assert.equal(created.status, 200);
	const { id } = await created.json() as { id: string };
	const chat = chatStore.getChat(id)!;
	assert.deepEqual(chat.repo, { root: sub, task: "Learn QualType" });
	assert.equal(chat.messages.length, 1);
	assert.equal((chat.messages[0] as { customType?: string }).customType, "repo-context");
	assert.equal(((chat.messages[0] as { details: { git?: { branch?: string } } }).details.git?.branch), "main");
	assert.equal("repo" in (chatStore.listChats().find((summary) => summary.id === id) as object), false, "summaries stay lean");

	const practice = await post({ title: "Practice", kind: "practice", repo: { path: plain } });
	assert.equal(practice.status, 200);
	assert.equal(chatStore.getChat((await practice.json() as { id: string }).id)!.repo?.root, plain);
});

// ── step 3: the `/learn` hand-off ───────────────────────────────────────────
const { prepareEngineeringContext } = await import("../src/server/repo-context.ts");
const { engineeringReturnCommand, isEngineeringContext } = await import("../src/core/contracts/repo.ts");
const { installLearnCommand, learnCommandContent, learnCommandState } = await import("../src/server/opencode-learn-command.ts");
const learnScript = await import("../scripts/learnharness-learn.mjs");

const SESSION = "ses_d34b6f1b3ffeK59LS1NE4TC06x";

test("engineering context is validated and titled best-effort", async () => {
	const ok = await prepareEngineeringContext({ opencodeSessionId: SESSION, summary: "  Fixing a lint.\nTouched lib.rs  " }, sub, async () => "Fix lint");
	assert.deepEqual(ok, { ok: true, engineering: { opencodeSessionId: SESSION, directory: sub, title: "Fix lint", summary: "Fixing a lint.\nTouched lib.rs" } });
	const untitled = await prepareEngineeringContext({ opencodeSessionId: SESSION, summary: "x" }, sub, async () => { throw new Error("down"); });
	assert.ok(untitled.ok && untitled.engineering.title === undefined);
	assert.match((await prepareEngineeringContext({ opencodeSessionId: "nope", summary: "x" }, sub) as { error: string }).error, /OpenCode session ID/);
	assert.match((await prepareEngineeringContext({ opencodeSessionId: SESSION, summary: " " }, sub) as { error: string }).error, /non-empty/);
	assert.match((await prepareEngineeringContext({ opencodeSessionId: SESSION, summary: "x".repeat(4001) }, sub) as { error: string }).error, /longer than 4000/);
	assert.match((await prepareEngineeringContext({ opencodeSessionId: SESSION, summary: "x", extra: 1 }, sub) as { error: string }).error, /unknown engineering field "extra"/);
	assert.equal(engineeringReturnCommand({ opencodeSessionId: SESSION, directory: "/home/me/my repo", summary: "x" }), `cd '/home/me/my repo' && opencode -s ${SESSION}`);
	assert.equal(isEngineeringContext({ opencodeSessionId: SESSION, directory: sub, summary: "x" }), true);
});

test("POST /api/chats records the hand-off on teach sessions with a repository only", async () => {
	const engineering = { opencodeSessionId: SESSION, summary: "Writing my first lint.\nlib.rs register_lint_passes" };
	assert.equal((await post({ title: "x", engineering })).status, 400, "no repository");
	assert.equal((await post({ title: "x", kind: "practice", repo: { path: sub }, engineering })).status, 400, "not teach");
	const bad = await post({ title: "x", repo: { path: sub }, engineering: { ...engineering, opencodeSessionId: "x" } });
	assert.equal((await bad.json() as { code: string }).code, "engineering-invalid");

	const created = await post({ title: "LateLintPass", repo: { path: sub }, engineering });
	assert.equal(created.status, 200);
	const chat = chatStore.getChat((await created.json() as { id: string }).id)!;
	assert.deepEqual(chat.engineering, { opencodeSessionId: SESSION, directory: sub, summary: engineering.summary });
	const marker = chat.messages[0] as { content: string; details: { engineering?: unknown } };
	assert.match(marker.content, new RegExp(`- Engineering session: \\(OpenCode ${SESSION}\\)`));
	assert.match(marker.content, /- What he was doing:\n {2}Writing my first lint\.\n {2}lib\.rs register_lint_passes/);
	assert.deepEqual(marker.details.engineering, chat.engineering);
});

test("the hand-off script parses stdin and arguments, and reports refusals in one line", async () => {
	assert.deepEqual(learnScript.parseHandoff("\nconcept: QualType's \"low bits\" $HOME\n---\nWorking on Sema.\nTouched Type.h\n"),
		{ concept: "QualType's \"low bits\" $HOME", summary: "Working on Sema.\nTouched Type.h" });
	assert.throws(() => learnScript.parseHandoff("QualType\n---\nx"), /concept:/);
	assert.throws(() => learnScript.parseHandoff("concept: x\n---\n"), /summary/);
	assert.deepEqual(learnScript.parseArguments(["--session", SESSION, "--dir", sub, "--no-open"]), { open: false, session: SESSION, dir: sub });
	assert.throws(() => learnScript.parseArguments(["--session", "", "--dir", sub]), /OPENCODE_SESSION_ID/);

	const calls: { url: string; body: unknown }[] = [];
	const ok = async (url: string | URL | Request, init?: RequestInit) => { calls.push({ url: String(url), body: JSON.parse(String(init?.body)) }); return new Response(JSON.stringify({ id: "chat_1" }), { status: 200 }); };
	const url = await learnScript.handoff({ session: SESSION, dir: sub, concept: "Late lint passes", summary: "s", base: "http://127.0.0.1:4000/", fetchLike: ok });
	assert.equal(url, "http://127.0.0.1:4000/chat/chat_1?draft=Late%20lint%20passes");
	assert.deepEqual(calls[0], { url: "http://127.0.0.1:4000/api/chats", body: { title: "Late lint passes", repo: { path: sub }, engineering: { opencodeSessionId: SESSION, summary: "s" } } });
	await assert.rejects(learnScript.handoff({ session: SESSION, dir: sub, concept: "c", summary: "s", fetchLike: async () => new Response(JSON.stringify({ error: "The repository folder does not exist: /x" }), { status: 400 }) }),
		/LearnHarness refused the session: The repository folder does not exist/);
	await assert.rejects(learnScript.handoff({ session: SESSION, dir: sub, concept: "c", summary: "s", fetchLike: async () => { throw new TypeError("fetch failed"); } }), /not reachable/);
});

test("the /learn command installs on request and replaces a differing file only when confirmed", () => {
	const file = path.join(scratch, "config", "opencode", "commands", "learn.md");
	const content = learnCommandContent("/opt/learn harness");
	assert.match(content, /node '\/opt\/learn harness\/scripts\/learnharness-learn\.mjs' --session "\$OPENCODE_SESSION_ID" --dir "\$PWD" <<'LEARNHARNESS'\nconcept: \$ARGUMENTS\n---\nSUMMARY\nLEARNHARNESS/);
	assert.equal(learnCommandState(file, content), "missing");
	assert.equal(installLearnCommand(false, file, content), "installed");
	assert.equal(fs.readFileSync(file, "utf8"), content);
	fs.writeFileSync(file, "my own /learn");
	assert.equal(learnCommandState(file, content), "differs");
	assert.equal(installLearnCommand(false, file, content), "refused");
	assert.equal(fs.readFileSync(file, "utf8"), "my own /learn");
	assert.equal(installLearnCommand(true, file, content), "installed");
	assert.equal(learnCommandState(file, content), "installed");
});
