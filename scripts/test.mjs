#!/usr/bin/env node
// Runs the test suite (or the files given) against a throwaway data folder,
// so tests never read or write the learning data in data/ or auth.json.
// A test that sets LH_DATA_DIR or LH_AUTH_FILE itself still wins.
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tsx = createRequire(import.meta.url).resolve("tsx/cli");
const args = process.argv.slice(2);
const flags = args.filter((a) => a.startsWith("-"));
const named = args.filter((a) => !a.startsWith("-"));
const files = named.length
	? named
	: fs.readdirSync(path.join(root, "tests")).filter((f) => /\.test\.tsx?$/.test(f)).sort().map((f) => path.join("tests", f));

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "learnharness-test-"));
const env = {
	...process.env,
	NODE_ENV: "test",
	LH_DATA_DIR: path.join(scratch, "data"),
	LH_AUTH_FILE: path.join(scratch, "auth.json"),
};

const child = spawn(process.execPath, [tsx, "--import", "./tests/helpers/short-element-diffs.mjs", "--test", ...flags, ...files], { cwd: root, env, stdio: "inherit" });
const forward = (signal) => child.kill(signal);
process.on("SIGINT", forward);
process.on("SIGTERM", forward);
child.on("exit", (code, signal) => {
	fs.rmSync(scratch, { recursive: true, force: true });
	process.exit(code ?? (signal ? 1 : 0));
});
