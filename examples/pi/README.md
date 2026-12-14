# Pi host adapter

This example registers manual, read-only commands in a trusted Pi session. The Pi SDK is optional. The extension supplies the host side of a delegation. It does not establish the origin of a Google connector request or enable live project access.

1. Install `@tiezbro/gemux@0.1.0` globally with npm, or build the source checkout with `pnpm build`. Keep the example and `dist/` together.
2. In your private `gemux.yaml`, configure a dedicated `upstream_agents` entry with `id: pi`, `type: native`, `adapter: pi`, a private token reference and only the permitted synthetic workspaces. The control listener stays on `127.0.0.1:8788`. The host token must not be the admin or data-plane secret.
3. In a separate, trusted Pi environment, supply that token as `GEMUX_PI_TOKEN` through a private launcher. For a global npm install, use `pi -e "$(npm root -g)/@tiezbro/gemux/examples/pi/gemux.js"`. For a source build, use the absolute path to the checkout's `examples/pi/gemux.js`. Do not put the token in a prompt, command line, workspace file or shell history. The example clears the variable once loaded. Re-launch with the private launcher to reload it. Other extensions in the same process share its trust boundary.
4. Run a trusted application that embeds `startDaemon` with a verified executor. The standalone CLI has no attached executor and reports `NOT_CONNECTED`. In an existing saved Pi conversation run `/gemux Inspect the fixture`. No tunnel, account or external project is configured by this example.

Commands return to the invoking Pi session without starting another model turn. Use `/gemux-resume <id>` for a lost reply and `/gemux-answer <id> <answer>` for a pending business question. Neither creates a second delegation.

Only after gemux explicitly hands off to this Pi session can you submit `/gemux-finish <id> <body>` in the original branch. Use the plan and verified changes in that handoff. This command submits the result text for server validation. It does not modify files, attest to changes, bypass checks or start another Gemini task.

Pi may defer creating the session file until it records a user or assistant message. If no file exists, use a saved Pi session with its file outside the worktree. The adapter refuses dispatch when it cannot verify the new delegation reference in the native Pi session file. No extra model turn is used to force persistence. Session replacement, branch divergence and a changed working directory do not transfer the old result to a new conversation.

An embedding host can explicitly opt in to a prompt-only tool via `allowAuto: true` on `registerPi`. The server, agent and trusted workspace must each permit automatic dispatch. The example leaves the tool disabled.

To test the adapter with an existing Pi SDK on Node 22.19 or newer, install the checkout's dependencies with `pnpm install --frozen-lockfile`, then run `pnpm build && node scripts/pi-smoke.mjs /path/to/node_modules/@earendil-works/pi-coding-agent` from the checkout. Append `--handoff` for the separate read-only handoff, resume and finish case. Both checks first verify that an unsaved session cannot dispatch. They use a temporary home, a synthetic worktree, ephemeral loopback endpoints and a synthetic Gemini executor. They do not install Pi or make a model request.

[Pi extension API](https://docs.pi.dev/latest/extensions)
