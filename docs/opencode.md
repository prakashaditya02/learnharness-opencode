# OpenCode

LearnHarness can use your installed **OpenCode** as a model provider, attach a session to the repository you are working in, take a hand-off from an OpenCode engineering session with `/learn`, and record what you have shown you understand. OpenCode owns sign-in, provider routing, model access, and billing; LearnHarness never reads or stores your OpenCode credentials.

## Set up

1. Install OpenCode and sign in to your providers there, on **the machine running the LearnHarness server**, under its OS user. LearnHarness talks to OpenCode's local background service; if it is not running, **Check again** reports that.
2. Turn on **Settings → Providers → External CLI → OpenCode**. This opt-in is **off by default**. The first check installs a hidden `learnharness` agent in `~/.config/opencode/agents/` that LearnHarness's sessions run under.
3. Choose models for **Strong**, **Cheap**, and **Vision** under **Settings → Agent → Models**. The list is read from OpenCode each time, so every model OpenCode can use and supports tool calls appears, named `provider/model` (for example `opencode-go/deepseek-v4.1-flash` or `opencode/deepseek-v4.1-flash-free`).

Thinking levels map to the OpenCode model variant of the same name, when the model has one. Vision models get the images of your latest message; images further back in the history are replayed as placeholders.

## What goes through OpenCode

LearnHarness keeps its own agent loop, tools, questions, saved history, and jobs. Each turn runs in an OpenCode session in a private temporary folder (`<tmp>/learnharness-opencode-runtime`), under the hidden agent, with OpenCode's own tools denied. LearnHarness's tools are offered to that session alone through a session-scoped tool server; any other tool call is refused.

The LearnHarness transcript, not the OpenCode session, is authoritative. A session can stay open while a tool waits for you (a question, for example). If it has closed, the next request starts a fresh session and replays the history as labelled text.

LearnHarness's file tools refuse OpenCode's configuration and data folders (`~/.config/opencode`, `~/.local/share/opencode`), so an agent cannot read your OpenCode credentials through them.

If LearnHarness stops while a question is open, its OpenCode session can stay in your session list. **Clean up tutor sessions** in the OpenCode settings removes those. It only removes sessions LearnHarness created, and skips any still in use.

## Costs

OpenCode models are **unpriced**: menus say **CLI billing**, and session meters count tokens but no dollars. OpenCode decides what is charged, including free-tier limits. When a free model's limit is reached, the turn fails with OpenCode's message (for example `Free usage limit reached`); choose another model or try later.

## Sessions about your repository

Attach a repository when you start a teaching or practice session: press **Repository** on the new-session screen, then enter the folder and, optionally, what you are working on. Non-git folders work too.

The session starts with a snapshot of the repository (root, branch, latest commit, uncommitted changes, your task), shown as a card at the top of the transcript. The tutor:

- reads code and docs with relative paths from the repository root (absolute paths still work where file access allows them),
- grounds concepts in your code and cites `path:line`,
- names prerequisites and related concepts the code depends on,
- calls `repo_status` when your work may have moved on since the snapshot.

The tutor is read-only: it never changes your files.

## `/learn`: from engineering to learning and back

In **Settings → Providers → External CLI → OpenCode**, press **Install /learn command**. This writes `~/.config/opencode/commands/learn.md`. If a different `learn.md` is already there, LearnHarness asks before replacing it.

Then, in any OpenCode session:

```
/learn QualType
```

The engineering agent writes a short summary of the work so far and runs the hand-off script, which creates a teaching session attached to the session's folder, with that summary, and opens it in your browser with the concept typed into the composer (not sent). The repository card shows where you came from and **Back to engineering**, with the command that reopens the same OpenCode session:

```sh
cd /path/to/repo && opencode -s <session id>
```

LearnHarness never writes to the engineering session.

`/learn` needs LearnHarness running in **browser mode** (`npm start` or `npm run dev`), at `http://localhost:3000` by default. Set `LEARNHARNESS_URL` in the environment OpenCode runs in to use another address. The desktop app only accepts requests from its own window, so `/learn` cannot reach it.

## What you have shown you understand

Alongside the knowledge graph, LearnHarness records evidence about **you**, per proposition:

- **demonstrated:** your answer correctly states, applies, or reasons from it,
- **partial:** the right direction, but incomplete or imprecise,
- **misconception:** you stated or relied on a belief that contradicts it.

Evidence is judged from your own answers and messages only, never from explanations you were given, and every verdict cites the answer it came from. A quiz answer graded wrong never counts as demonstrated. Your latest verdict is your current status. Judging runs on the **Cheap** model after teaching turns and after extraction, once the teaching around your answer has been extracted into the graph. Each answer is judged once.

When a tutor message that a proposition was extracted from cites a file in your repository, the proposition is linked to that file, line, and symbol.

Where it shows:

- the graph's node card: **What you've shown** and **In your code**,
- the prober and practice agents: a `learner_understanding` tool, so they build on what you have shown and address misconceptions directly,
- `GET /api/graph/understanding`.

The records are plain JSONL files beside the graph: `graph/evidence.jsonl`, `graph/applications.jsonl` and `graph/evidence-coverage.jsonl` in your data folder. Deleting a session or a proposition deletes the evidence and code links that cite it.

## Limits

- `/learn` works with browser mode only, not the desktop app.
- Windows is untested for the OpenCode features. `/learn` uses bash syntax (`$PWD`, a heredoc) and works only when OpenCode's shell is bash, such as Git Bash. The **Back to engineering** command uses `&&`, which needs PowerShell 7 or bash; in Windows PowerShell 5.1, run its `cd` and `opencode -s` parts separately. Running LearnHarness and OpenCode inside WSL avoids both.
- The evidence judge's model usage is not yet counted in the graph's cost display.
- Evidence waits for extraction: in a short session, press **Extract** in the session's extraction-coverage popover if you want it judged before the extraction threshold is reached.

## Troubleshooting

| Symptom | Check |
| --- | --- |
| No OpenCode models | OpenCode is installed and its background service is running under the server's OS user; press **Check again**. |
| A model is missing | It must support tool calls. Check it works in OpenCode itself. |
| `Free usage limit reached` | OpenCode's free-tier limit; pick another model or wait. |
| `/learn` says LearnHarness is not reachable | Start LearnHarness in browser mode, or set `LEARNHARNESS_URL`. |
| `/learn` refused the session | The message names the reason, for example a folder that no longer exists. |
| `/learn` fails on Windows with a syntax error | OpenCode's shell is not bash. Use Git Bash as OpenCode's shell, or run both apps in WSL. |
| Stray "LearnHarness tutor" sessions in OpenCode | **Clean up tutor sessions** in the OpenCode settings. |
