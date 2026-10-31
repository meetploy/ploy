import { db, eq, tables } from "@meetploy/db";

import { resolveCloneCredentials } from "./clone-credentials.js";
import { checkoutVerifiedCommit } from "./migration-source.js";

export async function verifyDeploymentSource(
	repository: typeof tables.repository.$inferSelect,
	project: Pick<typeof tables.project.$inferSelect, "id" | "repositoryId">,
	deployment: Pick<
		typeof tables.deployment.$inferSelect,
		"id" | "projectId" | "branch" | "commitSha"
	>,
): Promise<void> {
	if (
		project.repositoryId !== repository.id ||
		deployment.projectId !== project.id
	) {
		throw new Error("Deployment source does not belong to this project");
	}
	const credentials = await resolveCloneCredentials(repository);
	// Verify ancestry in a fresh, hardened checkout before any install/build
	// scripts receive project secrets. Fetching a fork SHA alone is not trust.
	const verified = await checkoutVerifiedCommit({
		cloneUrl: credentials?.cloneUrl ?? repository.cloneUrl,
		token: credentials?.auth ?? null,
		branch: deployment.branch,
		commitSha: deployment.commitSha,
	});
	await verified.dispose();
	await db
		.update(tables.deployment)
		.set({ sourceVerified: true })
		.where(eq(tables.deployment.id, deployment.id));
}
