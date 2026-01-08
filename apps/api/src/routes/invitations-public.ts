import { createRoute, OpenAPIHono } from "@hono/zod-openapi";
import { setCookie } from "hono/cookie";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import { apiAuth as auth } from "@/auth/config.js";

import {
	db,
	eq,
	InvitationStatus,
	OrganizationRole,
	tables,
} from "@meetploy/db";
import { logger } from "@meetploy/logger";

import type { ServerTypes } from "@/vars.js";

export const invitationsPublic = new OpenAPIHono<ServerTypes>();

// Optional authentication middleware
invitationsPublic.use("/*", async (c, next) => {
	const session = await auth.api.getSession({ headers: c.req.raw.headers });

	if (session?.user) {
		c.set("user", session.user);
		c.set("session", session.session);
	}

	return await next();
});

const invitationDetailsSchema = z.object({
	id: z.string(),
	email: z.string(),
	role: z.nativeEnum(OrganizationRole),
	status: z.nativeEnum(InvitationStatus),
	expiresAt: z.date(),
	organization: z.object({
		id: z.string(),
		name: z.string(),
	}),
	invitedBy: z.object({
		name: z.string().nullable(),
	}),
});

// Get invitation details by token
const getInvitation = createRoute({
	method: "get",
	path: "/{token}",
	request: {
		params: z.object({
			token: z.string(),
		}),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						invitation: invitationDetailsSchema.openapi({}),
						isExpired: z.boolean(),
						isAuthenticated: z.boolean(),
						userEmail: z.string().nullable(),
					}),
				},
			},
			description: "Invitation details",
		},
	},
});

invitationsPublic.openapi(getInvitation, async (c) => {
	const { token } = c.req.param();
	const user = c.get("user");

	const invitation = await db.query.organizationInvitation.findFirst({
		where: { token },
		with: {
			organization: true,
			invitedBy: true,
		},
	});

	if (!invitation) {
		throw new HTTPException(404, { message: "Invitation not found" });
	}

	const now = new Date();
	const isExpired =
		invitation.status !== InvitationStatus.PENDING ||
		invitation.expiresAt < now;

	return c.json({
		invitation: {
			id: invitation.id,
			email: invitation.email,
			role: invitation.role,
			status: invitation.status,
			expiresAt: invitation.expiresAt,
			organization: {
				id: invitation.organization!.id,
				name: invitation.organization!.name,
			},
			invitedBy: {
				name: invitation.invitedBy!.name,
			},
		},
		isExpired,
		isAuthenticated: !!user,
		userEmail: user?.email || null,
	});
});

// Accept invitation
const acceptInvitation = createRoute({
	method: "post",
	path: "/{token}/accept",
	request: {
		params: z.object({
			token: z.string(),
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

invitationsPublic.openapi(acceptInvitation, async (c) => {
	const { token } = c.req.param();
	const user = c.get("user");

	if (!user) {
		// Set cookie so the invitation can be processed after signup/login
		setCookie(c, "ploy_org_invitation", token, {
			path: "/",
			httpOnly: true,
			secure: process.env.NODE_ENV === "production",
			maxAge: 60 * 60, // 1 hour
			sameSite: "Lax",
		});

		throw new HTTPException(401, {
			message: "Please sign in or create an account to accept this invitation",
		});
	}

	const invitation = await db.query.organizationInvitation.findFirst({
		where: { token },
		with: {
			organization: true,
		},
	});

	if (!invitation) {
		throw new HTTPException(404, { message: "Invitation not found" });
	}

	// Check if invitation is valid
	const now = new Date();
	if (invitation.status !== InvitationStatus.PENDING) {
		throw new HTTPException(400, {
			message: `This invitation has been ${invitation.status}`,
		});
	}

	if (invitation.expiresAt < now) {
		// Mark as expired
		await db
			.update(tables.organizationInvitation)
			.set({ status: InvitationStatus.EXPIRED })
			.where(eq(tables.organizationInvitation.id, invitation.id));

		throw new HTTPException(400, {
			message: "This invitation has expired",
		});
	}

	// Check if user is already a member
	const existingMember = await db.query.userOrganization.findFirst({
		where: {
			userId: user.id,
			organizationId: invitation.organizationId,
		},
	});

	if (existingMember) {
		// Mark invitation as accepted anyway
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

	// Accept the invitation - add user to organization
	await db.transaction(async (tx) => {
		// Add user to organization
		await tx.insert(tables.userOrganization).values({
			userId: user.id,
			organizationId: invitation.organizationId,
			role: invitation.role,
		});

		// Mark invitation as accepted
		await tx
			.update(tables.organizationInvitation)
			.set({
				status: InvitationStatus.ACCEPTED,
				acceptedAt: new Date(),
				acceptedByUserId: user.id,
			})
			.where(eq(tables.organizationInvitation.id, invitation.id));

		// Mark onboarding as completed for invited users
		await tx
			.update(tables.user)
			.set({ onboardingCompleted: true })
			.where(eq(tables.user.id, user.id));
	});

	logger.info("Organization invitation accepted", {
		invitationId: invitation.id,
		organizationId: invitation.organizationId,
		userId: user.id,
	});

	return c.json({
		message: "Invitation accepted successfully",
		organizationId: invitation.organizationId,
	});
});
