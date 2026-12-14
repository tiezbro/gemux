<p align="center">
  <img src="./assets/readme/gemux.png" width="92" height="92" alt="gemux">
</p>

<h1 align="center">gemux</h1>

<p align="center"><strong>Gemini Multiplexer</strong></p>

<p align="center">
  <a href="./LICENSE"><img alt="GPL-3.0-only" src="https://img.shields.io/badge/license-GPL--3.0--only-blue?style=flat-square"></a>
  <a href="./package.json"><img alt="Node.js 22.5.0 or newer" src="https://img.shields.io/badge/Node.js-%3E%3D22.5.0-339933?style=flat-square"></a>
  <a href="./src/mcp/contracts.ts"><img alt="MCP 2025-11-25" src="https://img.shields.io/badge/MCP-2025--11--25-6754bf?style=flat-square"></a>
  <a href="https://github.com/tiezbro/gemux/actions/workflows/ci.yml"><img alt="Continuous integration" src="https://github.com/tiezbro/gemux/actions/workflows/ci.yml/badge.svg?branch=main"></a>
</p>

<p align="center"><strong>English</strong> · <a href="./README.zh-CN.md">简体中文</a> · <a href="./CHANGELOG.md">Changelog</a>　｜　<a href="#how">Highlights</a> · <a href="#architecture">Architecture</a> · <a href="#sessions">Session wake-up</a> · <a href="#features">Capabilities</a> · <a href="#setup">Setup</a> · <a href="#install-prompt">Install with an agent</a></p>

We built gemux to make the Gemini web app a **full-capability coding subagent** for the agents you already use.

**Connect `@gemux` once. Gemini follows the agent that delegates the work.** Your main agent might be on `main` while a subagent fixes sign-in on `fix/login`. When the subagent makes the call, Gemini works in its checkout, including the two files it edited but hasn't committed.

You can switch projects while Gemini changes the code, adds tests and runs checks. A finished answer goes back to the original conversation. If Gemini has to stop, the original caller continues from the last confirmed step. **Nobody has to do the finished work twice.**

<sub>Thanks to the <a href="https://github.com/DicSeek/gemlatch">GemLatch</a> team. Using their project gave us the idea for gemux.</sub>

<a name="how"></a>

## Highlights

| Capability | What gemux does |
| --- | --- |
| **Gemini takes the lead** | Gemini handles the edit, tests and checks it can perform. If the last step needs a local device, the caller takes just that step. |
| **Task by default, Chat when you choose** | Coding tasks default to Gemini’s `Task + Neon`. You can also select `Chat`. If you request High, gemux checks that `Chat + Neon High` is available before sending the task. |
| **Set up once** | One Google account, one Ego Lite instance and one `@gemux` connection cover approved projects and linked worktrees. No per-repository setup. |
| **Concurrent agents** | Each keeps a separate Gemini conversation. Writes to a shared worktree take turns. Other worktrees can run in parallel. |
| **Permission inheritance** | Gemini inherits the caller's delegable permissions. It can use the tools within that grant without asking again at each step. |
| **Wake the right session** | Switch windows while work runs. Results, questions and handoffs wake the originating session. |
| **Automatic repair** | Failed checks go straight to Gemini for up to three repair attempts. No one has to relay the errors. |
| **Recovery and handoff** | Check the plan, file versions and outstanding operations. The original agent resumes unfinished work once it is safe to write. |
| **Persistent conversations** | Archiving releases the tab but preserves the binding. The next delegation restores the conversation. |
| **Direct delivery, zero extra model turns** | A host can display the verified answer without asking another model to paraphrase it. |
| **Background operation** | Ego Lite keeps working when you close the local management page. |

[**Copy the installer prompt**](#install-prompt) · [Set up Gemini manually](#setup) · [Open the local console](http://127.0.0.1:8788/)

## Getting upstream token use as close to zero as possible

Suppose Gemini needs two rounds of fixes before the third check passes. gemux sends both failures straight back to Gemini. A host with direct delivery then displays the verified answer in the original conversation.

**From dispatch to delivery, the upstream model can use zero additional tokens.** Save those tokens for work that needs the caller’s judgment, such as combining results, resolving a conflict or finishing a task.

[![How a task flows from its caller to Gemini, then back as a finished answer or a handoff.](./assets/readme/delegation.svg)](./assets/readme/delegation.svg)

> Fix the redirect after sign-in, add a regression test and try it on the phone plugged into my laptop.

Only the original agent can reach the phone. It would be a shame to give it all the coding and testing just for that last step.

Gemini can track down the lost callback URL, add a failing test, fix the redirect and run the project checks. The caller gets the device test. It opens the same files Gemini just edited. There's no patch to forward or branch to switch.

**Development changes hands once.** The agent that delegated the work takes it back. If the caller was a subagent, its parent and siblings don't inherit the task. Gemini can still perform a separate read-only review.

![Handoff example. Codex resumes at step four with three completed steps and two changed files.](./assets/readme/handoff.png)

*Another point where sign-in work can change hands. The original Codex session keeps both edits and starts at step four.*

### We cut the connection right after the first file landed

In an early experiment, Pi delegated a parser bug to Gemini. The plan had two steps. Write a regression test, then fix the parser. Just after the test reached disk, we cut the connection before Gemini could report back.

**Pi never got a handoff message. It still knew which file to edit next.**

After confirming that Gemini had stopped writing, Pi inspected the worktree. The new test was there. The parser hadn't changed. Seven tests passed and seven failed. Pi changed only the parser. All 14 tests passed, and a separate Gemini session approved the change in a read-only review. Nobody typed “continue.”

We ran it again with another agent editing the same line first. Seven passed, seven failed. This time Pi kept the other agent’s work, and the review returned `CHANGES_REQUESTED`.

The same seven failures called for an edit in one run and a stop in the other. **A checklist tells you what someone did. The files tell you whether it's safe to pick up where they left off.**

<a name="architecture"></a>

## Three conversations, two worktrees, one `@gemux`

[![Agents delegate through the upstream MCP. Dedicated Gemini conversations use one connector to reach the right worktree after each request is verified.](./assets/readme/architecture.svg)](./assets/readme/architecture.svg)

A and B are both working on sign-in. A is investigating a redirect. B is rewriting error messages. One chat per project would mix their discussions. A fresh chat per task would make A explain the bug again tomorrow.

**The worktree decides which files to use. The session decides which conversation to continue. The grant decides what Gemini can do this turn.**

| Question | How gemux resolves it |
| --- | --- |
| **Which files?** | Follow the direct caller’s Git worktree, branch and approved subdirectory. A and B share files. C can work on the cache in a separate worktree without waiting. |
| **Which chat?** | Bind the caller, native session, fork and working context to a Gemini conversation. A and B keep their own chats. Returning to a verified worktree can restore the original conversation. |
| **Which permissions?** | Recheck the caller, role and grant on each turn. Yesterday’s conversation can continue without carrying yesterday’s write access into a read-only task. |

That’s the **Multiplexer** in Gemini Multiplexer. The upstream MCP accepts delegations. Gemini uses the shared `@gemux` connection to call the tool MCP. Before any read or write, gemux verifies the conversation, the working directory and the current grant.

Use your coding agent directly or through an orchestrator such as Paseo, Orca or T3 Code. The adapter establishes the actual caller and working directory. Your existing tools retain control of branches and worktrees.

<a name="sessions"></a>

## You've switched projects. Where does the answer go?

You delegate an export feature in Pi, then open a different window to work on an API. Gemini needs one decision. Should an empty CSV still include a header?

The question appears in the Pi session where you asked for the export. Reply “yes” and Gemini picks up the existing plan. You don't have to find its browser tab or resend the brief.

**Waking a session and calling its model are two different things.**

- **The test is fixable.** The failing assertion goes back to Gemini. The caller keeps waiting.
- **The answer is ready.** A host that supports direct delivery displays the original text after safety checks. The goal for a single finished answer is zero extra model turns.
- **A person needs to decide.** The original conversation explains what's missing. You handle Google sign-in and consent on Google's own pages.
- **The caller needs to take over.** The original agent gets the plan, confirmed changes, conflicts and remaining steps. It spends its reasoning budget on the work that still needs doing.

If the session disconnects, the caller can retrieve the result by delegation ID. A lost receipt doesn't start the task over or send the answer to whichever window happens to be in front.

### Archive on Friday, pick up on Monday

[![A first delegation binds a chat. The answer wakes its caller. Archiving releases the tab, and a later delegation restores the same chat.](./assets/readme/session.svg)](./assets/readme/session.svg)

Archive the sign-in conversation on Friday and gemux closes its tab once outstanding work settles. Unarchive it on Monday to check the discussion and the browser stays quiet.

Then you ask for a regression test covering an expired session. Now gemux reopens the original Gemini chat, checks the account and worktree, and issues a fresh grant. You still have the edits. Gemini still has the discussion about why you made them.

Only confirmed deletion triggers a replacement conversation, using the minimum approved context from the host. A login timeout or a slow page leaves the original binding intact.

<a name="features"></a>

## Full capability list

### Three MCP tools for the upstream agent

| Tool | Purpose |
| --- | --- |
| `delegate_turn` | Start a delegation, resume it, answer a question or submit the result of an explicit handoff. |
| `cross_review` | Ask a separate read-only session to review selected files, a Git diff or a completed delegation. |
| `reset_session` | Start a fresh Gemini conversation after earlier work drains in order. |

### Nine MCP tools for Gemini

When Gemini claims a task, it gets the capabilities available for that turn. A read-only caller delegates read access. If you allow edits in `src/` but want to control the test command, define a project preset. Gemini can submit its edit for verification without getting permission to run arbitrary commands.

| Tool | What it does |
| --- | --- |
| `claim_turn` | Retrieve the goal, constraints, plan, progress, worktree snapshot and required checks. |
| `code_search` | Search by text or regular expression with locations and surrounding lines. |
| `code_outline` | Find classes, functions, signatures and nesting before reading a full file. |
| `batch_read` | Read files or line ranges in batches. Redact sensitive values and fingerprint the original bytes. |
| `git_diff` | Inspect working, staged, base-relative or turn-specific changes. |
| `safe_patch` | Check the plan and file version, take a snapshot and apply precise edits. Reject stale patches. |
| `rollback_turn` | Restore a snapshot or a turn while protecting later work by others. |
| `scoped_exec` | Run an approved preset within its worktree, scope and time budget. |
| `submit_turn` | Submit a plan, ask a question, request verification, hand off, deliver or report a failure. |

### Automation and runtime behavior

| Capability | Behavior |
| --- | --- |
| Delegation | `manual` by default. Allow trusted automation with `auto`, keep the connection but disable delegation with `off`, or skip Gemini for one task. |
| Permission inheritance | Allow only capabilities the caller holds, can delegate and the environment can enforce. Revocation takes effect immediately. Broader grants apply to new tasks. |
| Worktree routing | Verify the working directory, branch, linked worktree and session fork. Stop on ambiguity instead of guessing a repository root. |
| Scheduling | Serialize a development session and admit one managed writer per physical worktree. Independent trees run concurrently. Waiting tasks use no execution slots. |
| Persistent sessions | Reuse conversations in the same working context. Release tabs on archive, restore on demand and rebind only after confirmed deletion. |
| Models | Prefer Task with Neon. An explicit High request requires a verifiable Chat + Neon High combination. Consider fallback only before sending. |
| Preferences | Resolve each setting in order from task, session, agent, project and global preferences, then check the combination. |
| Text attachments | Verify approved paths and versions. Redact before upload. Up to eight UTF-8 text files and 8 MiB total per batch. |
| Verification and repair | One initial verification and up to three repairs. Return fixable failures to the same conversation. If only the final answer is missing, request just that answer. |
| Independent review | `off` by default. Use `advisory` for feedback or `required` for explicit approval. Review does not return development to Gemini after a handoff. |
| Recovery | Check fingerprints before writing and reuse confirmed outcomes on retries. Undo a partial batch in reverse order, preserving conflicting edits. |
| Browser resources | Retain sign-in in a dedicated profile. Adjust warm tabs and concurrent work separately. Protect active pages, drafts and pending confirmations. |
| Configuration and records | Keep static settings in one `gemux.yaml`. SQLite stores bindings, tasks, snapshots and operation records. Preview, back up and revert configuration changes. |

[Tool contracts](./src/mcp/contracts.ts) · [Sample configuration](./gemux.example.yaml) · [Security](./SECURITY.md)

<a name="console"></a>

## Leave the web console closed

Ego Lite runs Gemini in the background. Open **[http://127.0.0.1:8788/](http://127.0.0.1:8788/)** in your regular browser to add an agent, adjust a setting or investigate a problem. Closing the console leaves the daemon running.

![Local web console showing projects, branches, callers, task progress and resource use.](./assets/readme/overview.png)

*Illustrative screens with sample data. Select an image below to enlarge it.*

| Connections · Inspect the agent and Gemini links | Overview · Find tasks waiting for the same worktree |
| :---: | :---: |
| [![Agent and Gemini app connections](./assets/readme/connections.png)](./assets/readme/connections.png) | [![Concurrent work and queued writes](./assets/readme/timeline.png)](./assets/readme/timeline.png) |
| **Settings · Warm tabs and concurrency** | **Settings · Verification and review** |
| [![Browser and resource settings](./assets/readme/preferences.png)](./assets/readme/preferences.png) | [![Verification and review settings](./assets/readme/checks.png)](./assets/readme/checks.png) |

If you register ten projects and work in two today, the other eight don't need to occupy memory. One project might also have three conversations. Which pages to keep, how many tasks to run and who can write depend on session activity, system load and worktree ownership respectively.

<a name="setup"></a>

## From installation to the first delegation

To have an agent do the setup, [copy the installer prompt](#install-prompt). For manual setup, begin with the three addresses below. These examples run gemux, your agent and Ego Lite on the same computer.

[![Connection map. Port 8788 serves the local console and upstream MCP. The Gemini web app in Ego Lite needs the public HTTPS tool endpoint.](./assets/readme/connections.svg)](./assets/readme/connections.svg)

| Where to enter it | Address |
| --- | --- |
| Your regular browser’s address bar | **`http://127.0.0.1:8788/`** |
| Your coding agent’s MCP server settings | `http://127.0.0.1:8788/upstream/mcp` |
| Gemini web app in Ego Lite → Custom apps | `https://mcp.example.com/mcp/<secret>` is an example. Copy the actual URL from the console. |

### 1. Install and open the local console

1. Select the package for your operating system and architecture from [gemux releases](https://github.com/tiezbro/gemux/releases). Verify it, install it and start the user service. For npm, check the package name, version and command against the same release notes.
2. Check that Git and [Ego Lite](https://lite.ego.app/) are installed. Open the [local gemux console](http://127.0.0.1:8788/), complete local authentication and open **Connections**.
3. Keep configuration, state and the dedicated browser profile outside project worktrees. Use separate credentials for administration, each agent and the Gemini endpoint.

### 2. Give Gemini a stable HTTPS address

Google's servers make the tool requests. A loopback URL entered in Gemini won't reach your development machine.

In **Connections → HTTPS endpoint**, use an existing domain or a [named Cloudflare Tunnel](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/routing-to-tunnel/). Preserve the path when routing requests.

```text
https://mcp.example.com/mcp/<secret>
                 ↓ preserve the path
http://127.0.0.1:8787/mcp/<secret>
```

Publish only the tool endpoint. **Keep port 8788, the management API and browser debugging ports private.** Check the route, then copy the full address from gemux. The example uses a placeholder. Treat the actual URL as a credential and keep it out of chats, screenshots and version control.

### 3. Link `@gemux` once in the Gemini web app

**Ego Lite runs the browser session. The custom MCP app belongs to your Google account.** You don’t need an MCP extension for Ego Lite or a new connector for each project.

1. Under **Connections → Ego Lite**, select the browser executable and a dedicated gemux profile. Open [Gemini](https://gemini.google.com/app) in that profile and sign in to the intended Google account yourself.
2. In the same profile, open [Connected Apps](https://gemini.google.com/apps). The entry may appear under **Settings → Connected Apps**, **Personal Intelligence → Connected Apps** or **Customize → Connectors**.
3. Under **Custom apps**, add an app. Paste the full HTTPS URL from step 2 into **MCP Server URL**. Select **Next**. Enter OAuth client details only if explicitly required by your deployment.
4. Review the domain, permissions and available actions. Check for `claim_turn`, `batch_read` and `submit_turn`. Use `gemux` as the display name and confirm the connection yourself after reviewing the consent screen.
5. In a new Gemini chat, type `@` and select **gemux** from the list. Confirm it appears as a selected app. Back in gemux, verify that the mention is `@gemux`, then run the connection check.

If the option is missing, check [Google's account, regional, language and history requirements](https://support.google.com/gemini/answer/17209137) and [Connected Apps settings](https://support.google.com/gemini/answer/13695044). Relink after changing the hostname or rotating the endpoint secret. A restart or a new project can reuse the same link.

**You only need to select the app manually to check the link.** For everyday work, delegate in your coding agent. gemux selects the app in the matching Gemini tab.

### 4. Connect the upstream agent and select projects

Open **Connections → Upstream agents**, select the agents you use, review the proposed user-level changes and back up the current settings before applying them. For a manual connection use the following values.

| Field | Value |
| --- | --- |
| Server name | `gemux` |
| Transport | Streamable HTTP |
| URL | `http://127.0.0.1:8788/upstream/mcp` |
| Authentication | A dedicated bearer credential for this host. Use the host's secure credential reference. |
| Session and working directory | Supplied by the host adapter. Leave them out of model prompts. |

Use the MCP settings for your version of [Codex](https://developers.openai.com/codex/mcp/), [Claude Code](https://code.claude.com/docs/en/mcp) or [Antigravity](https://antigravity.google/docs/mcp/). [Pi](https://docs.pi.dev/latest/extensions) uses its native extension. After tool discovery, check the actual caller and working directory in the session.

Under **Settings → Project scope**, select projects or parent directories and exclusions. Start with read-only access to a temporary project. New projects can inherit an existing grant when exactly one trusted template matches. Discovering a project never authorizes its scripts.

### 5. Verify a complete round trip

Create `probe.txt` in a temporary Git worktree and put a random line of text in it. Do not include the answer in your prompt. In the upstream agent, ask for a read-only delegation.

> Ask Gemini to read probe.txt in this worktree and return the first line verbatim. Do not change any files or read the file on Gemini's behalf.

In Pi, start the request with `/gemux`. Under **Overview → Task details**, verify the caller, worktree, Gemini read and result. Look for both the matching tool record and the correct line in the original conversation.

Repeat with a file of the same name but different contents in another temporary worktree. Run both delegations concurrently. Each caller should see only its own line. Use **Connections → Check connection** to check request attribution and cross-session refusal. Once verified, enable your own projects under **Settings → Project scope** and choose writable directories and required checks.

<details>
<summary><strong>Where to look if a step fails</strong></summary>

| Symptom | Check |
| --- | --- |
| The console won't open | Confirm gemux runs on this machine and port 8788 is free. Loopback on another computer points to that computer. |
| Gemini can't reach the server | Check DNS, TLS, tunnel routing and the complete path to port 8787. A wrong path or secret returns an empty 404. |
| `@gemux` is missing | Check the account in the dedicated profile, the app toggle and its display name. Select it from the `@` list. |
| The agent lists tools but can't delegate | Check host credentials, actual working directory, project scope and delegation mode. `NOT_CONNECTED` means no executor is attached. |
| A reply is missing | Look up the original delegation ID. Check whether the work landed or the result was delivered before submitting anything again. |

Pi uses `/gemux-resume` for an existing delegation, `/gemux-answer` for clarification and `/gemux-finish` only after an explicit handoff.

</details>

<details>
<summary><strong>Verify the local protocol and repair loop from source</strong></summary>

Use Git, Node.js 22.5.0 or newer and pnpm 10.34.10. These checks run in temporary directories with a synthetic executor and require no Google account.

```sh
git clone https://github.com/tiezbro/gemux.git
cd gemux
pnpm install --frozen-lockfile
pnpm test test/gatekeeper-loop.test.ts
pnpm typecheck
pnpm test
pnpm build
pnpm smoke
```

The [repair test](./test/gatekeeper-loop.test.ts) deliberately changes `40` to an incorrect `41`. The caller keeps waiting after the failed assertion. A retry with a stale fingerprint is refused. The executor rereads the file, writes `42`, verifies it and delivers. One delegation covers both checks.

</details>

[Continuous integration](https://github.com/tiezbro/gemux/actions/workflows/ci.yml) · [GPL-3.0-only](./LICENSE) · [Third-party notices](./NOTICE) · gemux is an independent project with no affiliation with Google.

<a name="install-prompt"></a>

## One-prompt setup

Copy this whole block into an agent that can operate your development machine. It defaults to the current agent and disposable test projects. Optionally add your approved agents, project directories, exclusions and existing public hostname. Leave all secrets out.

```text
Install and configure gemux on this machine. Verify a read-only delegation.
Official repository https://github.com/tiezbro/gemux

Carry out the authorized steps. Reuse existing configuration and resume
from the last completed step after interruptions. Never ask for or print
passwords, tokens, private MCP URLs or cookies in this conversation.

1. Check OS, architecture, Git, Ego Lite, existing gemux installations,
   ports and user-level agent configuration. Verify the release, installation
   procedure and checksum against the official repository. Reuse a compatible
   version. If no trusted release exists, report that and do not install an
   unrelated package with the same name.

2. Preview and back up configuration changes. Preserve existing MCP entries
   and user edits. Run a user service. Keep configuration, browser profile,
   secrets and state outside all worktrees. Generate or reuse separate secrets
   for the admin, the host and tool access. Open http://127.0.0.1:8788/
   and keep the management port local.

3. Reuse an approved stable HTTPS endpoint where possible. Route only
   /mcp/<secret> to 127.0.0.1:8787 without rewriting the path. Never expose
   port 8788 or browser debugging ports. If a domain, tunnel or new network
   approval is missing, finish independent preparation and list the gaps once.

4. Use gemux to open the dedicated Ego Lite profile. Go to
   https://gemini.google.com/apps. Pause on the relevant screen when I need
   to sign in, link gemux or consent. I will copy the complete HTTPS URL from
   the local console and confirm it myself. Then verify the @gemux selection.

5. Connect the current agent to http://127.0.0.1:8788/upstream/mcp with its
   dedicated credential and host adapter over Streamable HTTP. Start with manual, read-only access
   and independent review off. Include only projects I approve. Do not expand
   directory access or run project scripts by default.

6. Use two disposable Git worktrees authorized only for this test. Create
   same-named files with different random contents. Ask Gemini to read each
   file without putting the answers in its prompts. Check real tool records,
   delivery to the right sessions and built-in cross-session refusal checks.
   Never count a mock or an upstream read as Gemini success. Keep real
   projects disabled if verification fails.

Clean up only the disposable data created for this check.
Report the installed version, console URL, agent setup, Gemini connection,
observed results, unfinished steps and rollback procedure. Distinguish
service startup, tool discovery and a successful live delegation.
```
