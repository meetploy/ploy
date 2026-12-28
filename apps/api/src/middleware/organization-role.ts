import { HTTPException } from "hono/http-exception";

import {
	db,
	OrganizationRole,
	OrganizationStatus,
	ProjectStatus,
} from "@meetploy/db";
import { canManageOrganization } from "@meetploy/shared";

import type { ServerTypes } from "@/vars.js";
import type { MiddlewareHandler } from "hono";

const MANAGER_REQUIRED_MESSAGE =
	"You must be an owner or admin of this organization to perform this action";
const MUTATING_METHODS = ["POST", "PUT", "PATCH", "DELETE"];

export async function assertOrganizationManager(
	userId: string,
	organizationId: string,
) {
	const membership = await db.query.userOrganization.findFirst({
		where: {
			userId: { eq: userId },
			organizationId: { eq: organizationId },
		},
		with: { organization: true },
	});

	if (
		!membership?.organization ||
		membership.organization.status === OrganizationStatus.DELETED
	) {
		throw new HTTPException(404, { message: "Organization not found" });
	}

	if (!canManageOrganization(membership.role)) {
		throw new HTTPException(403, { message: MANAGER_REQUIRED_MESSAGE });
	}

	return membership;
}

/**
 * Any member who can change code (everyone except viewers): creating Ploy Git
 * repositories, minting push credentials, and building or rolling back
 * deployments.
 */
export async function assertOrganizationMember(
	userId: string,
	organizationId: string,
) {
	const membership = await db.query.userOrganization.findFirst({
		where: {
			userId: { eq: userId },
			organizationId: { eq: organizationId },
		},
		with: { organization: true },
	});

	if (
		!membership?.organization ||
		membership.organization.status === OrganizationStatus.DELETED
	) {
		throw new HTTPException(404, { message: "Organization not found" });
	}

	if (membership.role === OrganizationRole.VIEWER) {
		throw new HTTPException(403, {
			message: "Viewers cannot make changes in this organization",
		});
	}

	return membership;
}

function requireAuthenticatedUser(
	user: ServerTypes["Variables"]["user"],
): asserts user is NonNullable<ServerTypes["Variables"]["user"]> {
	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}
}

export function requireOrgRole(
	organizationIdParam = "orgId",
): MiddlewareHandler<ServerTypes> {
	return async (c, next) => {
		const user = c.get("user");
		requireAuthenticatedUser(user);
		const organizationId = c.req.param(organizationIdParam);

		if (!organizationId) {
			throw new HTTPException(400, {
				message: "Organization ID is required",
			});
		}

		await assertOrganizationManager(user.id, organizationId);
		await next();
	};
}

export function requireProjectOrgRole(
	projectIdParam = "projectId",
): MiddlewareHandler<ServerTypes> {
	return async (c, next) => {
		const user = c.get("user");
		requireAuthenticatedUser(user);
		const projectId = c.req.param(projectIdParam);

		if (!projectId) {
			throw new HTTPException(400, { message: "Project ID is required" });
		}

		const project = await db.query.project.findFirst({
			where: {
				id: { eq: projectId },
				status: { ne: ProjectStatus.DELETED },
			},
			columns: { organizationId: true },
		});

		if (!project) {
			throw new HTTPException(404, { message: "Project not found" });
		}

		await assertOrganizationManager(user.id, project.organizationId);
		await next();
	};
}

function requireRoleForMethods(
	middleware: MiddlewareHandler<ServerTypes>,
	methods: readonly string[],
): MiddlewareHandler<ServerTypes> {
	const protectedMethods = new Set(methods);

	return async (c, next) => {
		if (!protectedMethods.has(c.req.method)) {
			await next();
			return;
		}

		await middleware(c, next);
	};
}

export function requireOrgRoleForMutations(
	organizationIdParam = "orgId",
): MiddlewareHandler<ServerTypes> {
	return requireRoleForMethods(
		requireOrgRole(organizationIdParam),
		MUTATING_METHODS,
	);
}

export function requireProjectOrgRoleForMutations(
	projectIdParam = "projectId",
	methods: readonly string[] = MUTATING_METHODS,
): MiddlewareHandler<ServerTypes> {
	return requireRoleForMethods(requireProjectOrgRole(projectIdParam), methods);
}
