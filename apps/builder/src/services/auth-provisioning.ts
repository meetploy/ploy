import { randomBytes } from "node:crypto";

import { db, ensureDatabasePlacement, eq, tables } from "@meetploy/db";

import {
	writeForOrganization,
	type ProjectOwner,
} from "./project-organization.js";

import type { PloyConfig } from "@meetploy/tools/build";

type AuthConfig = NonNullable<PloyConfig["auth"]>;
// Insert-only defaults: redeploys must preserve settings changed in the dashboard.
export function newAuthSettings(auth?: AuthConfig): {
	allowSignups: boolean;
	requireEmailVerification: boolean;
	verificationLinkSameBrowser: boolean;
} {
	return {
		allowSignups: auth?.allow_signups === true,
		requireEmailVerification: auth?.require_email_verification ?? true,
		verificationLinkSameBrowser: auth?.verification_link_same_browser === true,
	};
}

/** Preserve existing IDs, but scope new auth databases to the project. */
export async function prepareAuthDatabase(
	organizationId: string,
	projectId: string,
	bindingName: string,
): Promise<string> {
	const existingAuth = await db.query.projectAuthBinding.findFirst({
		where: { projectId: { eq: projectId } },
	});
	const existingDatabase = existingAuth
		? undefined
		: await db.query.projectDatabaseBinding.findFirst({
				where: {
					projectId: { eq: projectId },
					bindingName: { eq: bindingName },
				},
			});
	const existingId = existingAuth?.databaseId ?? existingDatabase?.databaseId;
	if (existingId) {
		await ensureDatabasePlacement({ databaseId: existingId });
		return existingId;
	}
	const name = `auth-${projectId}-${bindingName.toLowerCase()}`;
	let database = await db.query.database.findFirst({
		where: { organizationId: { eq: organizationId }, name: { eq: name } },
	});
	if (!database) {
		[database] = await db
			.insert(tables.database)
			.values({ name, organizationId, region: "us-central1" })
			.returning();
	}
	await ensureDatabasePlacement({ databaseId: database.id });
	return database.id;
}

/** Publish only after direct initialization, or pending an isolated migrator. */
export async function syncAuthBinding(options: {
	isProduction: boolean;
	project: ProjectOwner;
	auth?: AuthConfig;
	databaseId?: string;
	schemaReady: boolean;
}): Promise<void> {
	const { isProduction, project, auth, databaseId, schemaReady } = options;
	if (!isProduction) {
		return;
	}
	const existing = await db.query.projectAuthBinding.findFirst({
		where: { projectId: { eq: project.id } },
	});
	if (!auth) {
		if (existing) {
			await db
				.delete(tables.projectAuthBinding)
				.where(eq(tables.projectAuthBinding.id, existing.id));
		}
		return;
	}
	if (!databaseId) {
		throw new Error(
			"Auth database must be provisioned before publishing its binding",
		);
	}
	if (existing) {
		// Keep dashboard settings, JWT secret, and readiness of already-ready
		// databases. Renaming a binding must not allocate another database.
		await writeForOrganization(project, async (tx) => {
			await tx
				.update(tables.projectAuthBinding)
				.set({
					bindingName: auth.binding,
					databaseId,
					schemaReady:
						schemaReady ||
						(existing.databaseId === databaseId && existing.schemaReady),
				})
				.where(eq(tables.projectAuthBinding.id, existing.id));
		});
	} else {
		await writeForOrganization(project, async (tx) => {
			await tx.insert(tables.projectAuthBinding).values({
				projectId: project.id,
				bindingName: auth.binding,
				databaseId,
				jwtSecret: randomBytes(32).toString("hex"),
				schemaReady,
				...newAuthSettings(auth),
			});
		});
	}
}
