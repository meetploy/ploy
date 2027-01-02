import { ListObjectsV2Command } from "@aws-sdk/client-s3";

import {
	and,
	db,
	DeploymentStatus,
	inArray,
	isNull,
	ProjectKind,
	tables,
} from "@meetploy/db";
import { logger } from "@meetploy/logger";
import { ASSET_INDEX_OBJECT_NAME, getS3Config } from "@meetploy/shared";

import { getS3Client } from "./upload.js";

import type { S3Client } from "@aws-sdk/client-s3";

const CONCURRENCY = 25;
const STATIC_ENTRIES = new Set([
	"assets/",
	"ploy-manifest.json",
	ASSET_INDEX_OBJECT_NAME,
]);

/** A static upload only has assets and their index; a worker has its code too. */
async function storedKind(
	client: S3Client,
	bucket: string,
	prefix: string,
): Promise<ProjectKind | null> {
	const { Contents = [], CommonPrefixes = [] } = await client.send(
		new ListObjectsV2Command({
			Bucket: bucket,
			Prefix: prefix,
			Delimiter: "/",
		}),
	);
	const entries = [
		...Contents.map((object) => object.Key),
		...CommonPrefixes.map((common) => common.Prefix),
	].flatMap((key) => key?.slice(prefix.length) || []);
	if (entries.some((entry) => !STATIC_ENTRIES.has(entry))) {
		return ProjectKind.DYNAMIC;
	}
	return entries.includes("assets/") ? ProjectKind.STATIC : null;
}

/**
 * Deployments without a kind are served as the project's current kind, which
 * may not be theirs: a build, a preview or the dashboard can have changed it.
 * Record what was really uploaded, and leave a deployment alone when its files
 * do not tell.
 */
export async function recordDeploymentKinds(projectId: string): Promise<void> {
	const { bucket } = getS3Config();
	if (!bucket) {
		return;
	}
	const deployments = await db.query.deployment.findMany({
		where: {
			projectId: { eq: projectId },
			status: { eq: DeploymentStatus.SUCCESS },
			kind: { isNull: true },
		},
		columns: { id: true },
	});
	if (!deployments.length) {
		return;
	}
	const client = getS3Client();
	for (let start = 0; start < deployments.length; start += CONCURRENCY) {
		const kinds = await Promise.all(
			deployments.slice(start, start + CONCURRENCY).map(async ({ id }) => ({
				id,
				kind: await storedKind(
					client,
					bucket,
					`sites/${projectId}/${id}/`,
				).catch((error: unknown) => {
					logger.warn("Could not read the kind of a deployment", {
						projectId,
						deploymentId: id,
						error: String(error),
					});
					return null;
				}),
			})),
		);
		for (const kind of [ProjectKind.STATIC, ProjectKind.DYNAMIC]) {
			const ids = kinds.flatMap((entry) =>
				entry.kind === kind ? [entry.id] : [],
			);
			if (ids.length) {
				await db
					.update(tables.deployment)
					.set({ kind })
					.where(
						and(
							inArray(tables.deployment.id, ids),
							isNull(tables.deployment.kind),
						),
					);
			}
		}
	}
}
