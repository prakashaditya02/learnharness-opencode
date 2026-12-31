<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/lh_banner_dark.png">
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/lh_banner_light.png">
    <img src="docs/assets/lh_banner_light.png" alt="LearnHarness" width="640">
  </picture>
</p>

<p align="center"><strong>LearnHarness + OpenCode: learn the concepts behind the code you are working on.</strong></p>

<p align="center">
  <a href="#run-it-in-your-browser">Run it</a> ·
  <a href="#what-this-version-adds">What this version adds</a> ·
  <a href="docs/opencode.md">OpenCode guide</a> ·
  <a href="docs/README.md">Documentation</a> ·
  <a href="#credit-and-license">Credit and license</a>
</p>

> [!NOTE]
> **This is a fork of [LearnHarness](https://github.com/amosblomqvist/learnharness) by Amos Blomqvist and contributors.** The teaching method, the agents, the knowledge graph, the app, and nearly all of the code are theirs. This fork adds an OpenCode integration, repository-aware tutoring, a `/learn` hand-off from engineering sessions, and a record of what you have shown you understand. It is licensed under the same [AGPL-3.0](LICENSE). For the official app and desktop downloads, see [learnharness.ai](https://learnharness.ai).

LearnHarness uses AI agents to plan and teach lessons from your current understanding to your goal. It builds a detailed picture of what you understand and how you reason. That picture is updated as you learn.

This version connects it to the work you are doing. You are deep in a codebase with OpenCode, hit a concept you don't really understand (Clang's `QualType`, say), type `/learn QualType`, and get a tutor that knows your repository, your branch, and what you were just doing. It teaches the concept against your own code, records what your answers show you understand, and sends you back to the same engineering session when you are done.

![LearnHarness teaching session](docs/assets/teaching-session.png)

## Run it in your browser

For the OpenCode features, install [OpenCode](https://opencode.ai) and sign in there first.

### macOS and Linux

You need **Node 26**, **git**, and a native build environment (on Linux, `build-essential` and Python 3; on macOS, the Xcode command line tools).

```bash
git clone https://github.com/prakashaditya02/learnharness-opencode.git
cd learnharness-opencode
npm ci
npm run plugins:setup
npm run build
npm start          # open http://localhost:3000
```

### On Windows

The same commands work in PowerShell. You need [Node 26](https://nodejs.org) and [Git for Windows](https://git-scm.com/download/win). If `npm ci` stops with a native build error, install the [Visual Studio Build Tools](https://visualstudio.microsoft.com/visual-cpp-build-tools/) with the **Desktop development with C++** workload, plus Python 3, then run `npm ci` again.

```powershell
git clone https://github.com/prakashaditya02/learnharness-opencode.git
cd learnharness-opencode
npm ci
npm run plugins:setup
npm run build
npm start          # open http://localhost:3000
```

To keep your data somewhere else, set the variable before starting: `$env:LH_DATA_DIR = "D:\learnharness-data"; npm start`.

The OpenCode provider, repository sessions, and the understanding record are written to be cross-platform but have not been tested on Windows yet. `/learn` uses bash syntax (`$PWD`, a heredoc), so it only works when OpenCode's shell is bash, such as Git Bash, and the **Back to engineering** command needs PowerShell 7 or bash for `&&` (in Windows PowerShell 5.1, run the `cd` and `opencode -s` parts separately). For the full OpenCode workflow on Windows today, run both LearnHarness and OpenCode inside [WSL](https://learn.microsoft.com/windows/wsl/install) and follow the Linux steps above.

### Choose your models

Open http://localhost:3000 and press **Set up your providers** above the composer:

- **With OpenCode:** turn on **Settings → Providers → External CLI → OpenCode**, then pick OpenCode models for **Strong**, **Cheap**, and **Vision**. No API keys are needed; OpenCode handles sign-in and billing.
- **Without OpenCode:** everything upstream supports still works: provider API keys, an installed Claude Code CLI, or a custom OpenAI-compatible endpoint, including a local model server. See [Getting started](docs/getting-started.md).

### Where your data lives

Your chats, graph, and settings are stored in `data/` inside the folder (set `LH_DATA_DIR` to keep them elsewhere). The server listens on `localhost` only and has no login; see [development](docs/development.md#other-devices-on-your-network) before opening it to other devices. After pulling changes, run `npm run build` again before `npm start`.

## What this version adds

### OpenCode as a model provider

Use the models you already have in OpenCode, including free ones, in every LearnHarness role. Models are read from OpenCode as they are, thinking levels map to OpenCode's model variants, and vision models receive your images. LearnHarness runs its turns in isolated OpenCode sessions with OpenCode's own tools turned off. It never reads or stores your OpenCode credentials, and its file tools refuse OpenCode's configuration folders.

### Tutoring about your repository

Attach a repository when you start a session (**Repository** on the new-session screen). The tutor gets a snapshot of the root, branch, latest commit, uncommitted changes, and your task. It reads your code and docs, cites `path:line`, connects the theory to the lines that implement it, and names prerequisites and related concepts the code depends on. It is read-only.

### `/learn`: from engineering to learning and back

Install the `/learn` command from the OpenCode settings once. Then, in any OpenCode session:

```
/learn QualType
```

The engineering agent summarizes what you were doing and opens a new teaching session in your browser, attached to that repository, with the concept ready in the composer. The session's repository card shows where you came from and the command that reopens the same OpenCode session (`cd <repo> && opencode -s <id>`), so you go back to engineering without losing context.

### A cited record of what you understand

As you answer, LearnHarness records, per knowledge-graph proposition, whether you have **demonstrated** it, shown it **partially**, or hold a **misconception** about it. Each verdict is judged only from your own answers, never from explanations you were given. Each one cites the answer it came from, and an answer graded wrong never counts as demonstrated. Propositions taught from your code are linked to the files and lines they came from. The graph's node card shows both (**What you've shown**, **In your code**), and the prober and practice agents use the record to build on what you know and address misconceptions directly.

### A walkthrough

1. In an OpenCode session in your LLVM checkout, you are adding a warning for `const` by-value parameters and reading `QualType::isConstQualified`.
2. `/learn QualType` opens a LearnHarness session that knows the repository and your task.
3. The prober checks what you already know with questions built from the real headers: what `ParmVarDecl` stores versus `FunctionProtoType`, and where the `const` of a typedef lives.
4. You get the typedef case wrong; it is recorded as a misconception, citing your reasoning. The tutor walks through `TypedefType` and `QualType::withConst` in your checkout, and your next explanation is recorded as demonstrated.
5. The repository card gives you `opencode -s <id>`; back in the engineering session you use `isLocalConstQualified()`.

The full guide, with set-up details, limits, and troubleshooting, is [docs/opencode.md](docs/opencode.md).

## How it works

1. **Measure.** Before teaching, the agent finds where your understanding ends on each part the lesson depends on. Your answers, confidence, and thinking show it where to start.
2. **Plan.** It works out a dependency map from that starting point to your goal. You can see the plan, and the lesson adapts when your understanding turns out different.
3. **Teach.** Each step builds on something you already understand. You predict, get an explanation, and check your understanding. Confusions are repaired before anything is built on them. The aim is for the goal to feel obviously true, not merely familiar.
4. **Practice.** Separate sessions pose varied problems that require the right knowledge to come to mind without being named first. Problems and hints adapt to your reasoning.

**Think out loud.** The thinking fields let you explain your reasoning, uncertainties, and reactions in your own words. This is how the agent gets a detailed picture rather than just a record of right and wrong answers. You can type or use dictation.

The agent can also research questions in the background, create visual explanations, show your own images in the lesson and mark them up with arrows and labels (including figures it crops straight out of your PDFs), and build interactive demonstrations.

## Knowledge that carries forward

What you are taught accumulates as propositions and reasoning chains: individual claims and the premises that lead to them. The graph shows this structure, with links back to the source sessions. You can also import notes. Future teaching sessions can read the graph instead of starting from scratch, and practice sessions can draw their material from it.

The graph itself stores ideas and their connections. In this version, what you have shown about each idea is kept in a separate, cited record beside it (see above), so a proposition is never marked as learned just because it was explained to you.

![LearnHarness knowledge graph](docs/assets/knowledge-graph.png)

## Your keys, your data

- **Your keys and models.** No subscription or markup. Billing depends on your provider, CLI, subscription, or local setup. The live cost meter estimates known API costs, not subscription, CLI (including OpenCode), or custom-endpoint charges.
- **Local storage.** Your chats, graph, evidence, settings, and API keys live on your machine as plain files you can inspect.
- **External services.** Models run through your configured providers. Model requests send the context needed for the task; web research and dictation also contact external services. Local storage does not mean offline processing.
- **Inspectable behavior.** System prompts are visible and editable.

## Development

```bash
npm run dev        # http://localhost:3000, reloads on changes
npm test           # fixtures and fake providers, in a throwaway data folder
npm run typecheck
npm run lint
```

See the [documentation index](docs/README.md), [development](docs/development.md) for setup and checks, and [architecture](docs/architecture.md) for the runtime. The desktop app and its release pipeline are upstream's ([desktop builds and releases](docs/desktop-release.md)); this fork is meant to be run from source in the browser, and `/learn` needs browser mode.

For trusted local plugins, start with the [authoring guide](docs/plugin-authoring.md) and the templates in [`examples/plugins/`](examples/plugins/).

## Credit and license

LearnHarness is created by [Amos Blomqvist](https://github.com/amosblomqvist) and [contributors](https://github.com/amosblomqvist/learnharness/graphs/contributors); the full upstream history is preserved in this repository. Report problems with the original app [upstream](https://github.com/amosblomqvist/learnharness/issues), and problems with the additions here in this repository's issues.

Licensed under the [GNU Affero General Public License v3.0](LICENSE), like the original. Third-party notices are in [docs/licenses](docs/licenses).
