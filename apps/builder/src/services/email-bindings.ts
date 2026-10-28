import { addLogEntry } from "@/utils/add-log-entry.js";

import { BuildLogLevel, db, eq, tables } from "@meetploy/db";

import type { PloyEmailConfig } from "@meetploy/tools";

/**
 * Stores the project's `email` settings so the send path can enforce them.
 * A deploy without an `email` section removes them.
 */
export async function syncEmailBinding(
	deploymentId: string,
	projectId: string,
	email: PloyEmailConfig | undefined,
): Promise<void> {
	if (!email) {
		await db
			.delete(tables.projectEmailBinding)
			.where(eq(tables.projectEmailBinding.projectId, projectId));
		return;
	}

	if (email.binding) {
		addLogEntry(
			deploymentId,
			BuildLogLevel.INFO,
			`Creating email binding: ${email.binding}${email.from ? ` (from ${email.from})` : ""}`,
		);
	}
	const values = {
		bindingName: email.binding ?? null,
		fromAddress: email.from ?? null,
		allowedFrom: email.allowed_from ?? [],
	};
	await db
		.insert(tables.projectEmailBinding)
		.values({ projectId, ...values })
		.onConflictDoUpdate({
			target: tables.projectEmailBinding.projectId,
			set: values,
		});
}
