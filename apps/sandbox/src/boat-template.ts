/**
 * Builds the Boat template (named snapshot) that sandboxes start from when
 * BOAT_TEMPLATE is set: a fresh sandbox gets the tooling below installed, its
 * disk is saved under the template name, and the build sandbox is deleted.
 * Saving under an existing name replaces it; running sandboxes are unaffected.
 *
 *   pnpm turbo run build --filter=sandbox
 *   BOAT_API_KEY=... pnpm --filter sandbox boat:template [name]
 *
 * (or `node dist/boat-template.js [name]` inside the sandbox service image).
 *
 * The name defaults to BOAT_TEMPLATE, then "ploy-sandbox".
 */
import { logger } from "@meetploy/logger";
import { shellQuote } from "@meetploy/sandbox-core";

import { createBoatApi, waitForBoatState } from "./boat-runtime.js";

/**
 * Tooling baked into the template on top of Boat's stock machine. Claude Code,
 * Codex and OpenCode ship with Boat; they are installed only if missing.
 * Empryo installs into ~/.empryo, so it is linked onto the default PATH for
 * non-login shells.
 */
const SETUP_SCRIPT = `set -euo pipefail
command -v claude >/dev/null || npm install -g @anthropic-ai/claude-code
command -v codex >/dev/null || npm install -g @openai/codex
command -v opencode >/dev/null || npm install -g opencode-ai
curl -fsSL https://empryo.com/install.sh | EMPRYO_QUIET=1 EMPRYO_PLAIN=1 bash
sudo ln -sf "$HOME/.empryo/bin/empryo" /usr/local/bin/empryo
for tool in claude codex opencode empryo; do
	echo "$tool: $("$tool" --version 2>&1 | head -n 1)"
done
`;

const SETUP_TIMEOUT_SECONDS = 600;
const SAVE_TIMEOUT_MS = 15 * 60_000;

async function main(): Promise<void> {
	// Compose passes unset optional vars as empty strings; treat those as unset.
	const name = process.argv[2] || process.env.BOAT_TEMPLATE || "ploy-sandbox";
	const api = createBoatApi();

	// noEnv keeps the account's own GitHub token, secrets and agent logins out
	// of the template, since every sandbox started from it runs customer code.
	const created = await api.create({
		createSandboxRequest: { noEnv: true, ttlSeconds: 3600 },
	});
	const sandboxId = created.sandbox.id;
	logger.info("Building Boat template", { name, sandboxId });

	try {
		await waitForBoatState(api, sandboxId);
		const setup = await api.command({
			sandboxId,
			commandRequest: {
				command: `bash -c ${shellQuote(SETUP_SCRIPT)}`,
				timeoutSeconds: SETUP_TIMEOUT_SECONDS,
			},
		});
		if (!("stdout" in setup) || !setup.success) {
			throw new Error(
				`Template setup failed: ${"stderr" in setup ? setup.stderr : "no output"}`,
			);
		}
		logger.info("Template tooling installed", {
			versions: setup.stdout.trim().split("\n").slice(-4),
		});

		await api.saveNamedSnapshot({
			namedSnapshotSaveRequest: { sandboxId, name },
		});
		const deadline = Date.now() + SAVE_TIMEOUT_MS;
		for (;;) {
			const { snapshot } = await api.getNamedSnapshot({ name });
			if (snapshot.status === "ready") {
				logger.info("Boat template saved", {
					name,
					sizeBytes: snapshot.sizeBytes,
				});
				break;
			}
			if (snapshot.status === "failed" || Date.now() > deadline) {
				throw new Error(
					`Saving template ${name} failed: ${snapshot.error ?? snapshot.status}`,
				);
			}
			await new Promise((resolve) => setTimeout(resolve, 5000));
		}
	} finally {
		await api.deleteSandbox({ sandboxId, xAsciiConfirmDelete: sandboxId });
	}
}

await main();
