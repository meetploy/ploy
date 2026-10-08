import { readFile } from "node:fs/promises";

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
 * The name defaults to BOAT_TEMPLATE, then "ploy-sandbox". It prints the new
 * snapshot id: set BOAT_TEMPLATE_SNAPSHOT_ID to it so the sandbox service
 * refuses to launch from a template that changed afterwards.
 */
import { logger } from "@meetploy/logger";
import { shellQuote } from "@meetploy/sandbox-core";

import { createBoatApi, waitForBoatState } from "./boat-runtime.js";

/**
 * Tooling baked into the template on top of Boat's stock machine. The agents
 * are installed at pinned versions (shadowing Boat's preinstalled copies) so
 * the template doesn't change with Boat's image. Install scripts are skipped
 * where the package works without them; Claude Code and OpenCode need theirs
 * to fetch their native binaries. Empryo is pinned, and its installer is
 * checked against a pinned SHA-256 (keep in sync with
 * infra/sandbox/default.dockerfile); it installs into ~/.empryo, so it is
 * linked onto the default PATH for non-login shells.
 */
const EMPRYO_VERSION = "3.9.3-beta";
const EMPRYO_INSTALLER_SHA256 =
	"4afa6893a739fc4794dcfb533adeea7b2dc466bb42040bca01779f70c584cb83";
const SETUP_SCRIPT = `set -euo pipefail
npm install -g --ignore-scripts @openai/codex@0.161.0
npm install -g @anthropic-ai/claude-code@2.1.293 opencode-ai@1.18.35
curl -fsSL https://empryo.com/install.sh -o /tmp/empryo-install.sh
echo "${EMPRYO_INSTALLER_SHA256}  /tmp/empryo-install.sh" | sha256sum -c -
EMPRYO_VERSION=${EMPRYO_VERSION} EMPRYO_QUIET=1 EMPRYO_PLAIN=1 bash /tmp/empryo-install.sh
rm /tmp/empryo-install.sh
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
	const buildProfile =
		name === (process.env.BUILD_SANDBOX_TEMPLATE || "ploy-build");
	const api = createBoatApi();
	let setupScript = SETUP_SCRIPT;
	if (buildProfile) {
		const tools = await readFile(
			new URL("../../../infra/builder-tool-versions", import.meta.url),
			"utf8",
		);
		const script = await readFile(
			new URL("../../../infra/sandbox/build-tools.sh", import.meta.url),
			"utf8",
		);
		const defaults = await readFile(
			new URL("../../../.tool-versions", import.meta.url),
			"utf8",
		);
		setupScript = `set -euo pipefail\nsudo apt-get update\nsudo apt-get install -y git rsync python3 build-essential ca-certificates curl xz-utils unzip gpg gpg-agent procps\nprintf %s ${shellQuote(tools + "\n" + defaults)} > /tmp/ploy-build-tool-versions\nprintf %s ${shellQuote(defaults)} > /home/user/.tool-versions\nbash -c ${shellQuote(script)} -- /tmp/ploy-build-tool-versions`;
	}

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
				command: `bash -c ${shellQuote(setupScript)}`,
				...(buildProfile
					? { detached: true }
					: { timeoutSeconds: SETUP_TIMEOUT_SECONDS }),
			},
		});
		if (buildProfile && "processId" in setup) {
			const deadline = Date.now() + 50 * 60_000;
			for (;;) {
				const status = await api.commandStatus({
					sandboxId,
					processId: setup.processId,
				});
				if (!status.running) {
					if (status.exitCode !== 0) {
						throw new Error("Build toolchain setup failed");
					}
					break;
				}
				if (Date.now() >= deadline) {
					throw new Error("Build toolchain setup timed out");
				}
				await new Promise((resolve) => setTimeout(resolve, 5000));
			}
		} else if (!("stdout" in setup) || !setup.success) {
			throw new Error(
				`Template setup failed: ${"stderr" in setup ? setup.stderr : "no output"}`,
			);
		}
		logger.info("Template tooling installed", {
			versions:
				"stdout" in setup ? setup.stdout.trim().split("\n").slice(-4) : [],
		});

		const { sandbox } = await api.get({ sandboxId });
		if (sandbox.holdsCreatorLogins !== false) {
			throw new Error(
				"Template sandbox holds account logins; refusing to save it as a template",
			);
		}
		await api.saveNamedSnapshot({
			namedSnapshotSaveRequest: { sandboxId, name },
		});
		const deadline = Date.now() + SAVE_TIMEOUT_MS;
		for (;;) {
			const { snapshot } = await api.getNamedSnapshot({ name });
			if (snapshot.status === "ready") {
				logger.info("Boat template saved", {
					name,
					snapshotId: snapshot.snapshotId,
					sizeBytes: snapshot.sizeBytes,
				});
				process.stdout.write(
					`${buildProfile ? "BUILD_SANDBOX_TEMPLATE_SNAPSHOT_ID" : "BOAT_TEMPLATE_SNAPSHOT_ID"}=${snapshot.snapshotId ?? ""}\n`,
				);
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
