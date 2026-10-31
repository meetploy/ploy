import { addLogEntry } from "@/utils/add-log-entry.js";

import { BuildLogLevel, db, DeploymentStatus, eq, tables } from "@meetploy/db";
import { logger } from "@meetploy/logger";

import { initializeAuthSchema } from "./auth-schema.js";
import { resolveCloneCredentials } from "./clone-credentials.js";
import {
	collectMigrationChecksums,
	runProjectDbMigrations,
} from "./db-migrations.js";
import {
	assertRegularMigrationFiles,
	checkoutVerifiedCommit,
	resolveCheckoutMigrations,
} from "./migration-source.js";

import type { DeploymentMigrationRow } from "./migration-runs.js";

const ACTIVE_DEPLOYMENT_STATUSES: string[] = [
	DeploymentStatus.SYNCING,
	DeploymentStatus.BUILDING,
	DeploymentStatus.UPLOADING,
];

export interface MigratorOptions {
	dbServiceUrl: string;
	/** Parent directory for temporary repository checkouts. */
	workDir?: string;
}

/**
 * Lists files the build output contains but the repository does not, or whose
 * content differs. Only the repository's files are ever executed; this tells
 * customers why a generated or modified migration was not applied.
 */
export function compareArtifactMigrations(
	artifact: Record<string, string>,
	repository: Record<string, string>,
): { generated: string[]; modified: string[] } {
	const generated: string[] = [];
	const modified: string[] = [];
	for (const [path, checksum] of Object.entries(artifact)) {
		const committed = repository[path];
		if (committed === undefined) {
			generated.push(path);
		} else if (committed !== checksum) {
			modified.push(path);
		}
	}
	return { generated: generated.sort(), modified: modified.sort() };
}

/**
 * Performs one deployment's database work: Ploy Auth schema for the project's
 * auth databases and, for production deployments, the customer migrations
 * committed at the deployment's commit on the production branch.
 */
export async function processDeploymentMigration(
	run: DeploymentMigrationRow,
	options: MigratorOptions,
): Promise<void> {
	const deployment = await db.query.deployment.findFirst({
		where: { id: { eq: run.deploymentId } },
		with: { project: { with: { repository: true } } },
	});
	const project = deployment?.project;
	if (!deployment || !project) {
		throw new Error("Deployment not found");
	}
	if (!ACTIVE_DEPLOYMENT_STATUSES.includes(deployment.status)) {
		throw new Error(`Deployment is ${deployment.status}`);
	}
	const deploymentId = deployment.id;
	// Reject previews BEFORE auth schema access, including auth-only runs.
	// The bindings below are shared production state, never preview resources.
	if (
		!project.repository ||
		deployment.branch !== project.repository.defaultBranch
	) {
		throw new Error(
			`Auth and DB migrations only run for the production branch ${project.repository?.defaultBranch ?? "(repository missing)"}; previews reuse production auth without applying migrations`,
		);
	}

	const [databaseBindings, authBindings] = await Promise.all([
		db.query.projectDatabaseBinding.findMany({
			where: { projectId: { eq: project.id } },
		}),
		db.query.projectAuthBinding.findMany({
			where: { projectId: { eq: project.id } },
		}),
	]);

	for (const binding of authBindings) {
		await initializeAuthSchema(binding.databaseId, options.dbServiceUrl);
		// Failed or interrupted initialization leaves new bindings unavailable;
		// every redeploy retries the idempotent schema before publishing them.
		await db
			.update(tables.projectAuthBinding)
			.set({ schemaReady: true })
			.where(eq(tables.projectAuthBinding.id, binding.id));
	}

	if (!run.applyMigrations) {
		return;
	}

	const repository = project.repository;
	if (!repository) {
		throw new Error("Project has no repository to read migrations from");
	}
	if (deployment.branch !== repository.defaultBranch) {
		throw new Error(
			`Migrations only run for the production branch ${repository.defaultBranch}`,
		);
	}

	addLogEntry(
		deploymentId,
		BuildLogLevel.INFO,
		`Reading DB migrations from ${repository.fullName}@${deployment.commitSha.slice(0, 7)} (verified on ${repository.defaultBranch})`,
	);
	const credentials = await resolveCloneCredentials(repository);
	const checkout = await checkoutVerifiedCommit({
		cloneUrl: credentials?.cloneUrl ?? repository.cloneUrl,
		token: credentials?.auth ?? null,
		branch: repository.defaultBranch,
		commitSha: deployment.commitSha,
		baseDir: options.workDir,
	});
	try {
		const location = await resolveCheckoutMigrations(checkout.dir, {
			basePath: project.base ?? undefined,
			baseDirectory: project.baseDirectory ?? undefined,
			ployConfigPath: project.ployConfigPath ?? undefined,
		});
		await assertRegularMigrationFiles(
			checkout.dir,
			deployment.commitSha,
			location.migrationsDir,
		);

		const { generated, modified } = compareArtifactMigrations(
			run.artifactChecksums ?? {},
			await collectMigrationChecksums(location.migrationsDir),
		);
		if (generated.length > 0) {
			addLogEntry(
				deploymentId,
				BuildLogLevel.WARNING,
				`Not applying DB migrations that are not committed to the repository: ${generated.join(", ")}. Commit generated migrations so they run on deploy.`,
			);
		}
		if (modified.length > 0) {
			addLogEntry(
				deploymentId,
				BuildLogLevel.WARNING,
				`The build changed these DB migrations; applying the committed versions instead: ${modified.join(", ")}`,
			);
		}

		await runProjectDbMigrations({
			deploymentId,
			migrationsDir: location.migrationsDir,
			organizationId: project.organizationId,
			databaseBindings: databaseBindings.map((binding) => ({
				bindingName: binding.bindingName,
				databaseId: binding.databaseId,
			})),
			authBindingNames: authBindings.map((binding) => binding.bindingName),
			dbServiceUrl: options.dbServiceUrl,
			onApplied: async (migration) => {
				await db.insert(tables.databaseMigrationAudit).values({
					projectId: project.id,
					deploymentId,
					databaseId: migration.databaseId,
					bindingName: migration.bindingName,
					commitSha: deployment.commitSha,
					filename: migration.filename,
					checksum: migration.checksum,
					source: "repository",
				});
				logger.info("Applied customer DB migration", {
					projectId: project.id,
					deploymentId,
					databaseId: migration.databaseId,
					filename: migration.filename,
					checksum: migration.checksum,
					commitSha: deployment.commitSha,
				});
			},
		});
	} finally {
		await checkout.dispose();
	}
}
