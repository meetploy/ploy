import { setTimeout as sleep } from "node:timers/promises";

import { ResponseError } from "@boatdev/sdk";

import { logger } from "@meetploy/logger";

import type { CommandStatusResponse } from "@boatdev/sdk";

export async function waitForTemplateSetup(
	readStatus: () => Promise<CommandStatusResponse>,
	{ timeoutMs = 50 * 60_000, intervalMs = 5000 } = {},
): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	let failures = 0;
	while (Date.now() < deadline) {
		const status = await readStatus().catch((error: unknown) => {
			if (
				error instanceof ResponseError &&
				[502, 503, 504].includes(error.response.status) &&
				++failures <= 12
			) {
				logger.warn("Retrying template setup status", {
					attempt: failures,
					status: error.response.status,
				});
				return null;
			}
			throw error;
		});
		if (status) {
			failures = 0;
			if (status.status === "lost") {
				throw new Error("Template setup process was lost");
			}
			if (!status.running) {
				if (status.exitCode !== 0) {
					throw new Error(
						`Build toolchain setup failed (${String(status.exitCode)}): ${status.stderr.slice(-4000)}\n${status.stdout.slice(-4000)}`,
					);
				}
				return;
			}
		}
		await sleep(Math.min(intervalMs, Math.max(0, deadline - Date.now())));
	}
	throw new Error("Build toolchain setup timed out");
}
