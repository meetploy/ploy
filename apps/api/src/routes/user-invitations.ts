import { createRoute, OpenAPIHono } from "@hono/zod-openapi";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import { acceptOrganizationInvitation } from "@/utils/org-invitation.js";

import {
	db,
	eq,
	InvitationStatus,
	OrganizationRole,
	tables,
} from "@meetploy/db";
import { logger } from "@meetploy/logger";

import type { ServerTypes } from "@/vars.js";

export const userInvitations = new OpenAPIHono<ServerTypes>();

// Invitations are addressed by email, which proves nothing until the mailbox is
// verified: otherwise anyone could sign up as an invited address and accept or
// decline that invitation.
function assertVerifiedEmail(user: { emailVerified: boolean }) {
	if (!user.emailVerified) {
		throw new HTTPException(403, {
			message: "Verify your email address to manage invitations",
		});
	}
}

const userInvitationSchema = z.object({
	id: z.string(),
	role: z.nativeEnum(OrganizationRole),
	createdAt: z.date(),
	expiresAt: z.date(),
	organization: z.object({
		id: z.string(),
		name: z.string(),
	}),
	invitedBy: z.object({
		name: z.string().nullable(),
		email: z.string(),
	}),
});

// List pending invitations for the current user
const listUserInvitations = createRoute({
	method: "get",
	path: "/invitations",
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						invitations: z.array(userInvitationSchema.openapi({})),
					}),
				},
			},
			description: "Pending invitations for the current user",
		},
	},
});

userInvitations.openapi(listUserInvitations, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}

	// Invitations are matched on the email address, which proves nothing until
	// the mailbox is verified.
	if (!user.emailVerified) {
		return c.json({ invitations: [] });
	}

	const invitations = await db.query.organizationInvitation.findMany({
		where: {
			// Invitation emails are stored lowercased
			email: user.email.toLowerCase(),
			status: InvitationStatus.PENDING,
			expiresAt: { gt: new Date() },
		},
		with: {
			organization: true,
			invitedBy: true,
		},
		orderBy: (invitation, { desc }) => [desc(invitation.createdAt)],
	});

	return c.json({
		invitations: invitations.map((invitation) => ({
			id: invitation.id,
			role: invitation.role,
			createdAt: invitation.createdAt,
			expiresAt: invitation.expiresAt,
			organization: {
				id: invitation.organization!.id,
				name: invitation.organization!.name,
			},
			invitedBy: {
				name: invitation.invitedBy!.name,
				email: invitation.invitedBy!.email,
			},
		})),
	});
});

// Accept an invitation addressed to the current user
const acceptUserInvitation = createRoute({
	method: "post",
	path: "/invitations/{invitationId}/accept",
	request: {
		params: z.object({
			invitationId: z.string(),
		}),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
						organizationId: z.string(),
					}),
				},
			},
			description: "Invitation accepted",
		},
	},
});

userInvitations.openapi(acceptUserInvitation, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}
	assertVerifiedEmail(user);

	const { invitationId } = c.req.param();

	const invitation = await db.query.organizationInvitation.findFirst({
		where: {
			id: invitationId,
		},
	});

	if (
		!invitation ||
		invitation.email.toLowerCase() !== user.email.toLowerCase()
	) {
		throw new HTTPException(404, { message: "Invitation not found" });
	}

	if (invitation.status !== InvitationStatus.PENDING) {
		throw new HTTPException(400, {
			message: `This invitation has been ${invitation.status}`,
		});
	}

	if (invitation.expiresAt < new Date()) {
		await db
			.update(tables.organizationInvitation)
			.set({ status: InvitationStatus.EXPIRED })
			.where(eq(tables.organizationInvitation.id, invitation.id));

		throw new HTTPException(400, { message: "This invitation has expired" });
	}

	// Check if user is already a member
	const existingMember = await db.query.userOrganization.findFirst({
		where: {
			userId: user.id,
			organizationId: invitation.organizationId,
		},
	});

	if (existingMember) {
		await db
			.update(tables.organizationInvitation)
			.set({
				status: InvitationStatus.ACCEPTED,
				acceptedAt: new Date(),
				acceptedByUserId: user.id,
			})
			.where(eq(tables.organizationInvitation.id, invitation.id));

		return c.json({
			message: "You are already a member of this organization",
			organizationId: invitation.organizationId,
		});
	}

	await acceptOrganizationInvitation(invitation, user.id);

	logger.info("Organization invitation accepted from dashboard", {
		invitationId: invitation.id,
		organizationId: invitation.organizationId,
		userId: user.id,
	});

	return c.json({
		message: "Invitation accepted successfully",
		organizationId: invitation.organizationId,
	});
});

// Decline an invitation addressed to the current user
const declineUserInvitation = createRoute({
	method: "post",
	path: "/invitations/{invitationId}/decline",
	request: {
		params: z.object({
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
			description: "Invitation declined",
		},
	},
});

userInvitations.openapi(declineUserInvitation, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}
	assertVerifiedEmail(user);

	const { invitationId } = c.req.param();

	const invitation = await db.query.organizationInvitation.findFirst({
		where: {
			id: invitationId,
		},
	});

	if (
		!invitation ||
		invitation.email.toLowerCase() !== user.email.toLowerCase()
	) {
		throw new HTTPException(404, { message: "Invitation not found" });
	}

	if (invitation.status !== InvitationStatus.PENDING) {
		throw new HTTPException(400, {
			message: "Only pending invitations can be declined",
		});
	}

	await db
		.update(tables.organizationInvitation)
		.set({ status: InvitationStatus.DECLINED })
		.where(eq(tables.organizationInvitation.id, invitation.id));

	logger.info("Organization invitation declined", {
		invitationId: invitation.id,
		organizationId: invitation.organizationId,
		userId: user.id,
	});

	return c.json({ message: "Invitation declined" });
});
