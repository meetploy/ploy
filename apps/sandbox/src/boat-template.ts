import { readFile } from "node:fs/promises";

/**
 * Builds the Boat template (named snapshot) that sandboxes start from when
 * BOAT_TEMPLATE is set: a fresh sandbox gets the tooling below installed, its
 * disk is saved under the template name, and the build sandbox is deleted.
 * Saving under an existing name replaces it; running sandboxes are unaffected.
 * The build template is then warmed: a sandbox started from it records which
 * files a build opens first, and is saved again under the same name.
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
import {
	templateToolVersions,
	waitForTemplateSetup,
} from "./boat-template-setup.js";

import type { BoatApi } from "@boatdev/sdk";

/**
 * Tooling baked into the template on top of Boat's stock machine. The agents
 * are installed at pinned versions (shadowing Boat's preinstalled copies) so
 * the template doesn't change with Boat's image. Install scripts are skipped
 * where the package works without them; Claude Code and OpenCode need theirs
 * to fetch their native binaries. Empryo uses the shared checksum-pinned
 * release installer from infra/sandbox/install-empryo.sh. It installs into
 * ~/.empryo, so it is linked onto the default PATH for non-login shells.
 */
const SETUP_SCRIPT = `set -euo pipefail
npm install -g --ignore-scripts @openai/codex@0.161.0
npm install -g @anthropic-ai/claude-code@2.1.293 opencode-ai@1.18.35
bash /tmp/ploy-install-empryo.sh
rm /tmp/ploy-install-empryo.sh
sudo ln -sf "$HOME/.empryo/bin/empryo" /usr/local/bin/empryo
for tool in claude codex opencode empryo; do
	echo "$tool: $("$tool" --version 2>&1 | head -n 1)"
done
`;

/**
 * Runs what every build runs first (git, the default node and package
 * managers, a dependency install) while the home directory is still loading,
 * then waits for loading to finish and for Boat to write the playbook.
 */
const WARM_SCRIPT = `set -euo pipefail
export HOME=/home/user ASDF_DATA_DIR=/home/user/.asdf PATH=/home/user/.asdf/bin:/home/user/.asdf/shims:/usr/local/bin:/usr/bin:/bin
cd "$HOME"
grep -qs ' /home/user fuse' /proc/mounts || echo "warning: home already loaded; nothing is recorded" >&2
for tool in git node npm pnpm yarn; do "$tool" --version; done
w=$(mktemp -d)
printf '{"name":"warm","private":true}' > "$w/package.json"
(cd "$w" && pnpm install && node -e 'require("node:fs")')
rm -rf "$w"
s=$(date +%s)
while grep -qs ' /home/user fuse' /proc/mounts; do
  [ $(($(date +%s) - s)) -lt 300 ] || { echo "home still loading after 300s" >&2; exit 1; }
  sleep 1
done
for i in $(seq 1 30); do [ -s .ascii/playbook.json ] && break; sleep 1; done
echo "playbook: $(wc -c < .ascii/playbook.json) bytes"`;

/** Boat's stock nvm (437 MB of Node.js) is unused: builds run asdf's Node.js. */
const SLIM_SCRIPT = `rm -rf /home/user/.nvm
du -sh /home/user`;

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
		setupScript = `set -euo pipefail\nsudo apt-get update\nsudo env DEBIAN_FRONTEND=noninteractive NEEDRESTART_MODE=l apt-get install -y git rsync python3 build-essential ca-certificates curl xz-utils unzip gpg gpg-agent procps\nprintf %s ${shellQuote(templateToolVersions(tools))} > /tmp/ploy-build-tool-versions\nprintf %s ${shellQuote(defaults)} > /home/user/.tool-versions\nbash -c ${shellQuote(script)} -- /tmp/ploy-build-tool-versions /home/user/.tool-versions\n${SLIM_SCRIPT}`;
	} else {
		const installer = await readFile(
			new URL("../../../infra/sandbox/install-empryo.sh", import.meta.url),
			"utf8",
		);
		setupScript = `set -euo pipefail\nprintf %s ${shellQuote(installer)} > /tmp/ploy-install-empryo.sh\n${SETUP_SCRIPT}`;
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
		const setupPath = "/home/user/ploy-template-setup.sh";
		await api.writeFile({
			sandboxId,
			fileWriteRequest: {
				path: setupPath,
				content: setupScript,
				encoding: "utf8",
			},
		});
		const setup = await api.command({
			sandboxId,
			commandRequest: {
				command: `bash ${shellQuote(setupPath)} && rm ${shellQuote(setupPath)}`,
				...(buildProfile
					? { detached: true }
					: { timeoutSeconds: SETUP_TIMEOUT_SECONDS }),
			},
		});
		if (buildProfile && "processId" in setup) {
			await waitForTemplateSetup(() =>
				api.commandStatus({ sandboxId, processId: setup.processId }),
			);
		} else if (!("stdout" in setup) || !setup.success) {
			throw new Error(
				`Template setup failed: ${"stderr" in setup ? setup.stderr : "no output"}`,
			);
		}
		logger.info("Template tooling installed", {
			versions:
				"stdout" in setup ? setup.stdout.trim().split("\n").slice(-4) : [],
		});

		let snapshotId = await saveTemplate(api, sandboxId, name);
		if (buildProfile) {
			snapshotId = await warmTemplate(api, name);
		}
		process.stdout.write(
			`${buildProfile ? "BUILD_SANDBOX_TEMPLATE_SNAPSHOT_ID" : "BOAT_TEMPLATE_SNAPSHOT_ID"}=${snapshotId}\n`,
		);
	} finally {
		await api.deleteSandbox({ sandboxId, xAsciiConfirmDelete: sandboxId });
	}
}

/** Save a sandbox under the template name and return the new snapshot id. */
async function saveTemplate(
	api: BoatApi,
	sandboxId: string,
	name: string,
): Promise<string> {
	if (name.startsWith("ploy-project-")) {
		throw Error(
			"Managed recipe snapshot names are append-only; use the recipe workflow",
		);
	}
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
		if (snapshot.status === "ready" && snapshot.snapshotId) {
			logger.info("Boat template saved", {
				name,
				snapshotId: snapshot.snapshotId,
				sizeBytes: snapshot.sizeBytes,
			});
			return snapshot.snapshotId;
		}
		if (snapshot.status === "failed" || Date.now() > deadline) {
			throw new Error(
				`Saving template ${name} failed: ${snapshot.error ?? snapshot.status}`,
			);
		}
		await new Promise((resolve) => setTimeout(resolve, 5000));
	}
}
/**
 * Record Boat's file playbook into the build template. A sandbox started from
 * a snapshot records which files it opens while its home directory is still
 * loading and saves that order once loading finishes; later starts fetch those
 * files first. A template built from scratch has no playbook, so start a
 * sandbox from it, run the build toolchain straight away, let loading finish,
 * and save it again under the same name. Returns the new snapshot id.
 */
async function warmTemplate(api: BoatApi, name: string): Promise<string> {
	const created = await api.create({
		createSandboxRequest: { noEnv: true, ttlSeconds: 3600, from: name },
	});
	const sandboxId = created.sandbox.id;
	logger.info("Warming Boat template", { name, sandboxId });
	try {
		await waitForBoatState(api, sandboxId);
		const warm = await api.command({
			sandboxId,
			commandRequest: {
				command: WARM_SCRIPT,
				timeoutSeconds: SETUP_TIMEOUT_SECONDS,
			},
		});
		if (!("stdout" in warm) || !warm.success) {
			throw new Error(
				`Template warm-up failed: ${"stderr" in warm ? warm.stderr : "no output"}`,
			);
		}
		logger.info("Template warm-up finished", {
			playbook: warm.stdout.trim().split("\n").slice(-1)[0],
		});
		return await saveTemplate(api, sandboxId, name);
	} finally {
		await api.deleteSandbox({ sandboxId, xAsciiConfirmDelete: sandboxId });
	}
}

await main();
