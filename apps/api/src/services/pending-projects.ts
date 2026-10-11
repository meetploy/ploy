import { scanRepositoryForPloyProjects } from "@/services/repo-scan.js";

import { db, eq, tables } from "@meetploy/db";
import { logger } from "@meetploy/logger";

import type { SourceFileReader } from "@meetploy/source";

/**
 * Diffs the ploy.yaml files detected at `ref` against the repository's
 * existing projects so the dashboard can surface new ones as pending without
 * auto-deploying them.
 */
export async function reconcilePendingProjects(
	repository: { id: string; name: string },
	reader: SourceFileReader,
	ref: string,
): Promise<void> {
	try {
		const scan = await scanRepositoryForPloyProjects(
			reader,
			repository.name,
			ref,
		);

		const allRepoProjects = await db.query.project.findMany({
			where: {
				repositoryId: { eq: repository.id },
			},
		});
		const enabledByPath = new Set<string>();
		for (const project of allRepoProjects) {
			// Legacy projects predate ployConfigPath; they implicitly own the
			// repo-root ploy.yaml. Don't surface it as new.
			enabledByPath.add(project.ployConfigPath ?? "ploy.yaml");
		}

		const existingPending = await db.query.repositoryPendingProject.findMany({
			where: {
				repositoryId: { eq: repository.id },
			},
		});
		const pendingByPath = new Set(
			existingPending.map((row) => row.ployConfigPath),
		);

		for (const detected of scan.projects) {
			if (
				enabledByPath.has(detected.configPath) ||
				pendingByPath.has(detected.configPath)
			) {
				continue;
			}

			await db.insert(tables.repositoryPendingProject).values({
				repositoryId: repository.id,
				ployConfigPath: detected.configPath,
				defaultName: detected.name,
			});

			logger.info("New ploy.yaml detected — pending project added", {
				repositoryId: repository.id,
				ployConfigPath: detected.configPath,
				defaultName: detected.name,
			});
		}

		await db
			.update(tables.repository)
			.set({ ployWorkspacePath: scan.workspacePath })
			.where(eq(tables.repository.id, repository.id));
	} catch (scanError) {
		logger.warn("Failed to scan repository on push", {
			repositoryId: repository.id,
			error: scanError instanceof Error ? scanError.message : String(scanError),
		});
	}
}
