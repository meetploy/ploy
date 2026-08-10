import crypto from "crypto";

import { createRoute, OpenAPIHono } from "@hono/zod-openapi";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import { sendOrganizationInvitation } from "@/utils/email.js";

import {
	db,
	eq,
	InvitationStatus,
	OrganizationRole,
	tables,
} from "@meetploy/db";
import { logger } from "@meetploy/logger";

import type { ServerTypes } from "@/vars.js";

export const invitations = new OpenAPIHono<ServerTypes>();

const invitationSchema = z.object({
	id: z.string(),
	email: z.string(),
	role: z.nativeEnum(OrganizationRole),
	status: z.nativeEnum(InvitationStatus),
	createdAt: z.date(),
	expiresAt: z.date(),
	invitedBy: z.object({
		id: z.string(),
		name: z.string().nullable(),
		email: z.string(),
	}),
});

// Create invitation
const createInvitation = createRoute({
	method: "post",
	path: "/{id}/invitations",
	request: {
		params: z.object({
			id: z.string(),
		}),
		body: {
			content: {
				"application/json": {
					schema: z.object({
						email: z.string().email(),
						role: z.nativeEnum(OrganizationRole),
					}),
				},
			},
		},
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
						invitation: invitationSchema.openapi({}),
					}),
				},
			},
			description: "Invitation created successfully",
		},
	},
});

invitations.openapi(createInvitation, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}

	const { id: organizationId } = c.req.param();
	const { email: rawEmail, role } = c.req.valid("json");
	const email = rawEmail.toLowerCase();

	// Check user has access to organization
	const userOrg = await db.query.userOrganization.findFirst({
		where: {
			userId: user.id,
			organizationId,
		},
	});

	if (!userOrg) {
		throw new HTTPException(403, {
			message: "You do not have access to this organization",
		});
	}

	// Only OWNER and ADMIN can create invitations
	if (
		userOrg.role !== OrganizationRole.OWNER &&
		userOrg.role !== OrganizationRole.ADMIN
	) {
		throw new HTTPException(403, {
			message: "Only owners and admins can invite members",
		});
	}

	// Only OWNER can invite other OWNERs
	if (
		role === OrganizationRole.OWNER &&
		userOrg.role !== OrganizationRole.OWNER
	) {
		throw new HTTPException(403, {
			message: "Only owners can invite other owners",
		});
	}

	// Check if user is already a member
	const existingUser = await db.query.user.findFirst({
		where: { email },
	});

	if (existingUser) {
		const existingMember = await db.query.userOrganization.findFirst({
			where: {
				userId: existingUser.id,
				organizationId,
			},
		});

		if (existingMember) {
			throw new HTTPException(400, {
				message: "User is already a member of this organization",
			});
		}
	}

	// Check for existing pending invitation
	const existingInvitation = await db.query.organizationInvitation.findFirst({
		where: {
			email,
			organizationId,
			status: InvitationStatus.PENDING,
		},
	});

	if (existingInvitation) {
		throw new HTTPException(400, {
			message:
				"An invitation has already been sent to this email. Use resend to send again.",
		});
	}

	// Get organization details
	const organization = await db.query.organization.findFirst({
		where: { id: organizationId },
	});

	if (!organization) {
		throw new HTTPException(404, { message: "Organization not found" });
	}

	// Generate secure token
	const token = crypto.randomBytes(32).toString("hex");

	// Set expiry to 365 days
	const expiresAt = new Date();
	expiresAt.setDate(expiresAt.getDate() + 365);

	// Create invitation
	const [invitation] = await db
		.insert(tables.organizationInvitation)
		.values({
			organizationId,
			email,
			role,
			token,
			invitedById: user.id,
			status: InvitationStatus.PENDING,
			expiresAt,
		})
		.returning();

	// Send invitation email
	await sendOrganizationInvitation({
		email,
		inviterName: user.name || user.email,
		organizationName: organization.name,
		role,
		token,
	});

	logger.info("Organization invitation created", {
		invitationId: invitation.id,
		organizationId,
		email,
		invitedById: user.id,
	});

	return c.json({
		message: "Invitation sent successfully",
		invitation: {
			id: invitation.id,
			email: invitation.email,
			role: invitation.role,
			status: invitation.status,
			createdAt: invitation.createdAt,
			expiresAt: invitation.expiresAt,
			invitedBy: {
				id: user.id,
				name: user.name,
				email: user.email,
			},
		},
	});
});

// List invitations
const listInvitations = createRoute({
	method: "get",
	path: "/{id}/invitations",
	request: {
		params: z.object({
			id: z.string(),
		}),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						invitations: z.array(invitationSchema.openapi({})),
					}),
				},
			},
			description: "List of invitations",
		},
	},
});

invitations.openapi(listInvitations, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}

	const { id: organizationId } = c.req.param();

	// Check user has access to organization
	const userOrg = await db.query.userOrganization.findFirst({
		where: {
			userId: user.id,
			organizationId,
		},
	});

	if (!userOrg) {
		throw new HTTPException(403, {
			message: "You do not have access to this organization",
		});
	}

	// Only OWNER and ADMIN can view invitations
	if (
		userOrg.role !== OrganizationRole.OWNER &&
		userOrg.role !== OrganizationRole.ADMIN
	) {
		throw new HTTPException(403, {
			message: "Only owners and admins can view invitations",
		});
	}

	const invitationsList = await db.query.organizationInvitation.findMany({
		where: {
			organizationId,
			status: InvitationStatus.PENDING,
		},
		with: {
			invitedBy: true,
		},
		orderBy: (invitation, { desc }) => [desc(invitation.createdAt)],
	});

	return c.json({
		invitations: invitationsList.map((inv) => ({
			id: inv.id,
			email: inv.email,
			role: inv.role,
			status: inv.status,
			createdAt: inv.createdAt,
			expiresAt: inv.expiresAt,
			invitedBy: {
				id: inv.invitedBy!.id,
				name: inv.invitedBy!.name,
				email: inv.invitedBy!.email,
			},
		})),
	});
});

// Revoke invitation
const revokeInvitation = createRoute({
	method: "delete",
	path: "/{id}/invitations/{invitationId}",
	request: {
		params: z.object({
			id: z.string(),
			invitationId: z.string(),
		}),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
					}),
				},
			},
			description: "Invitation revoked",
		},
	},
});

invitations.openapi(revokeInvitation, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}

	const { id: organizationId, invitationId } = c.req.param();

	// Check user has access to organization
	const userOrg = await db.query.userOrganization.findFirst({
		where: {
			userId: user.id,
			organizationId,
		},
	});

	if (!userOrg) {
		throw new HTTPException(403, {
			message: "You do not have access to this organization",
		});
	}

	// Only OWNER and ADMIN can revoke invitations
	if (
		userOrg.role !== OrganizationRole.OWNER &&
		userOrg.role !== OrganizationRole.ADMIN
	) {
		throw new HTTPException(403, {
			message: "Only owners and admins can revoke invitations",
		});
	}

	const invitation = await db.query.organizationInvitation.findFirst({
		where: {
			id: invitationId,
			organizationId,
		},
	});

	if (!invitation) {
		throw new HTTPException(404, { message: "Invitation not found" });
	}

	if (invitation.status !== InvitationStatus.PENDING) {
		throw new HTTPException(400, {
			message: "Only pending invitations can be revoked",
		});
	}

	await db
		.update(tables.organizationInvitation)
		.set({ status: InvitationStatus.REVOKED })
		.where(eq(tables.organizationInvitation.id, invitationId));

	logger.info("Organization invitation revoked", {
		invitationId,
		organizationId,
		revokedById: user.id,
	});

	return c.json({ message: "Invitation revoked" });
});

// Resend invitation
const resendInvitation = createRoute({
	method: "post",
	path: "/{id}/invitations/{invitationId}/resend",
	request: {
		params: z.object({
			id: z.string(),
			invitationId: z.string(),
		}),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
					}),
				},
			},
			description: "Invitation resent",
		},
	},
});

invitations.openapi(resendInvitation, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}

	const { id: organizationId, invitationId } = c.req.param();

	// Check user has access to organization
	const userOrg = await db.query.userOrganization.findFirst({
		where: {
			userId: user.id,
			organizationId,
		},
	});

	if (!userOrg) {
		throw new HTTPException(403, {
			message: "You do not have access to this organization",
		});
	}

	// Only OWNER and ADMIN can resend invitations
	if (
		userOrg.role !== OrganizationRole.OWNER &&
		userOrg.role !== OrganizationRole.ADMIN
	) {
		throw new HTTPException(403, {
			message: "Only owners and admins can resend invitations",
		});
	}

	const invitation = await db.query.organizationInvitation.findFirst({
		where: {
			id: invitationId,
			organizationId,
		},
		with: {
			organization: true,
		},
	});

	if (!invitation) {
		throw new HTTPException(404, { message: "Invitation not found" });
	}

	if (invitation.status !== InvitationStatus.PENDING) {
		throw new HTTPException(400, {
			message: "Only pending invitations can be resent",
		});
	}

	// Resend invitation email
	await sendOrganizationInvitation({
		email: invitation.email,
		inviterName: user.name || user.email,
		organizationName: invitation.organization!.name,
		role: invitation.role,
		token: invitation.token,
	});

	logger.info("Organization invitation resent", {
		invitationId,
		organizationId,
		resentById: user.id,
	});

	return c.json({ message: "Invitation resent" });
});
