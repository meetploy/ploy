import { db, tables } from "@doku/db";
import { logger } from "@doku/logger";

export async function createPendingDeployment(
	repositoryId: string,
	commitSha: string,
): Promise<string> {
	try {
		const [deployment] = await db
			.insert(tables.deployment)
			.values({
				repositoryId,
				commitSha,
				status: "pending",
				startedAt: new Date(),
			})
			.returning();

		logger.info("Created pending deployment", {
			deploymentId: deployment.id,
			repositoryId,
			commitSha,
		});

		return deployment.id;
	} catch (error) {
		logger.error(
			"Failed to create pending deployment",
			error instanceof Error ? error : new Error(String(error)),
		);
		throw error;
	}
}
