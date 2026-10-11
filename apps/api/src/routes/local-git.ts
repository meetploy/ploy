import { Hono } from "hono";

import {
	findPloyRepositoryByStorageId,
	handlePloyPush,
} from "@/services/storage-push.js";

import { logger } from "@meetploy/logger";
import { handleLocalGitRequest, isLocalGitConfigured } from "@meetploy/source";

import type { ServerTypes } from "@/vars.js";

/**
 * Development-only git smart HTTP endpoint for Ploy Git repositories stored
 * on the local disk. Authenticated by the short-lived token in the remote URL.
 */
export const localGit = new Hono<ServerTypes>();

localGit.all("/*", async (c) => {
	if (!isLocalGitConfigured()) {
		return await c.notFound();
	}
	const path = c.req.path.replace(/^\/git/, "");
	return await handleLocalGitRequest(
		c.req.raw,
		path,
		async (repoId, updates) => {
			const repository = await findPloyRepositoryByStorageId([repoId]);
			if (!repository) {
				return;
			}
			for (const update of updates) {
				await handlePloyPush(repository, update).catch((error: unknown) => {
					logger.error(
						"Failed to process local Ploy Git push",
						error instanceof Error ? error : new Error(String(error)),
					);
				});
			}
		},
	);
});
