import {
	uniqueNamesGenerator,
	adjectives,
	animals,
	NumberDictionary,
} from "unique-names-generator";

import { db, tables } from "@ploy/db";
import { logger } from "@ploy/logger";

const domain = process.env.CUSTOM_DOMAIN || "ploy.localtest.me";

export function generateDeploymentUrl(): string {
	const protocol = process.env.USE_LOCAL === "true" ? "http" : "https";
	const numberDictionary = NumberDictionary.generate({ min: 100, max: 999 });
	const name = uniqueNamesGenerator({
		dictionaries: [adjectives, animals, numberDictionary],
		separator: "-",
		length: 3,
	});
	return `${protocol}://${name}.${domain}`;
}

export async function createPendingDeployment(
	repositoryId: string,
	commitSha: string,
): Promise<string> {
	try {
		const url = generateDeploymentUrl();
		const [deployment] = await db
			.insert(tables.deployment)
			.values({
				repositoryId,
				commitSha,
				status: "pending",
				url,
				startedAt: new Date(),
			})
			.returning();

		logger.info("Created pending deployment", {
			deploymentId: deployment.id,
			repositoryId,
			commitSha,
			url,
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
