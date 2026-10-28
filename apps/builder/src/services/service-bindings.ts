import { db, ProjectStatus } from "@meetploy/db";

import { getServiceBranch, getServiceProject } from "./ploy-config.js";

import type { PloyConfig } from "./ploy-config.js";

export interface ServiceBindingTarget {
	bindingName: string;
	/** Target project and branch, encoded by {@link serviceBindingTargetId}. */
	targetId: string;
}

/** A service binding names a project the organization does not uniquely have. */
export class ServiceBindingTargetError extends Error {}

/**
 * syncBindings compares a single target id per binding, so a service
 * binding's target project and branch are encoded into one key: retargeting
 * the binding or changing its branch both register as an update.
 */
export function serviceBindingTargetId(
	targetProjectId: string,
	targetBranch: string | null | undefined,
): string {
	return `${targetProjectId}#${targetBranch ?? ""}`;
}

export function parseServiceBindingTargetId(targetId: string): {
	targetProjectId: string;
	targetBranch: string | null;
} {
	const separator = targetId.indexOf("#");
	return {
		targetProjectId: targetId.slice(0, separator),
		targetBranch: targetId.slice(separator + 1) || null,
	};
}

/**
 * Resolves each service binding in ploy.yaml to the active project of the
 * organization it names. The target is never auto-created, so a name that
 * matches no project, or more than one, throws instead of binding an
 * arbitrary project.
 */
export async function resolveServiceBindingTargets(
	organizationId: string,
	service: NonNullable<PloyConfig["service"]>,
): Promise<ServiceBindingTarget[]> {
	const targets: ServiceBindingTarget[] = [];
	for (const [bindingName, value] of Object.entries(service)) {
		const targetProjectName = getServiceProject(value);
		const projects = await db.query.project.findMany({
			where: {
				organizationId: { eq: organizationId },
				name: { eq: targetProjectName },
				status: { eq: ProjectStatus.ACTIVE },
			},
			columns: { id: true },
			limit: 2,
		});
		const [project] = projects;
		if (!project) {
			throw new ServiceBindingTargetError(
				`Service binding ${bindingName} targets project '${targetProjectName}', which does not exist in this organization`,
			);
		}
		if (projects.length > 1) {
			throw new ServiceBindingTargetError(
				`Service binding ${bindingName} targets project '${targetProjectName}', but more than one project in this organization has that name. Rename one of them.`,
			);
		}
		targets.push({
			bindingName,
			targetId: serviceBindingTargetId(project.id, getServiceBranch(value)),
		});
	}
	return targets;
}
