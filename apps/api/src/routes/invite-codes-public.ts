import { createRoute, OpenAPIHono } from "@hono/zod-openapi";
import { setCookie } from "hono/cookie";
import { z } from "zod";

import { apiAuth as auth } from "@/auth/config.js";

import { db, OrganizationRole, tables } from "@meetploy/db";
import { logger } from "@meetploy/logger";

import type { ServerTypes } from "@/vars.js";

export const inviteCodesPublic = new OpenAPIHono<ServerTypes>();

// Optional authentication middleware - sets user if authenticated, but doesn't block
inviteCodesPublic.use("/*", async (c, next) => {
	const session = await auth.api.getSession({ headers: c.req.raw.headers });

	if (session?.user) {
		c.set("user", session.user);
		c.set("session", session.session);
	}

	return await next();
});

const validateInviteCodeSchema = z.object({
	code: z.string().min(1, "Invite code is required"),
});

const validateInviteCode = createRoute({
	method: "post",
	path: "/validate",
	request: {
		body: {
			content: {
				"application/json": {
					schema: validateInviteCodeSchema,
				},
			},
		},
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						valid: z.boolean(),
						message: z.string(),
					}),
				},
			},
			description: "Invite code validation result.",
		},
		400: {
			content: {
				"application/json": {
					schema: z.object({
						valid: z.boolean(),
						message: z.string(),
					}),
				},
			},
			description: "Invalid invite code.",
		},
	},
});

inviteCodesPublic.openapi(validateInviteCode, async (c) => {
	const { code } = c.req.valid("json");
	const authUser = c.get("user");

	const inviteCode = await db.query.inviteCode.findFirst({
		where: {
			code,
		},
	});

	if (!inviteCode) {
		return c.json(
			{
				valid: false,
				message: "Invalid invite code",
			},
			400,
		);
	}

	const usage = await db.query.inviteCodeUsage.findFirst({
		where: {
			inviteCodeId: inviteCode.id,
		},
	});

	if (usage) {
		return c.json(
			{
				valid: false,
				message: "This invite code has already been used",
			},
			400,
		);
	}

	// If user is authenticated, check if they already exist in the database
	if (authUser) {
		const userId = authUser.id;

		logger.info("Authenticated user validating invite code", {
			userId,
			inviteCodeId: inviteCode.id,
		});

		// Check if user exists in database (not just in session)
		const userExists = await db.query.user.findFirst({
			where: {
				id: userId,
			},
		});

		// If user doesn't exist in DB yet, they're in the middle of signup flow
		// Just set the cookie and let the Better Auth after hook handle it
		if (!userExists) {
			logger.info("User not yet in database, deferring to signup flow", {
				userId,
			});
			setCookie(c, "ploy_invite_code", code, {
				path: "/",
				httpOnly: true,
				secure: process.env.NODE_ENV === "production",
				maxAge: 60 * 30,
				sameSite: "Lax",
			});

			return c.json({
				valid: true,
				message: "Invite code is valid",
			});
		}

		// Check if user already has an organization
		const existingOrg = await db.query.userOrganization.findFirst({
			where: {
				userId,
			},
		});

		if (existingOrg) {
			logger.info("User already has organization", { userId });
			return c.json({
				valid: true,
				message: "You already have an organization",
			});
		}

		// Create organization and consume invite code for existing users (OAuth flow)
		await db.transaction(async (tx) => {
			// Create a default organization
			const [organization] = await tx
				.insert(tables.organization)
				.values({
					name: "Default Organization",
				})
				.returning();

			// Link user to organization
			await tx.insert(tables.userOrganization).values({
				userId,
				organizationId: organization.id,
				role: OrganizationRole.OWNER,
			});

			// Record the usage
			await tx.insert(tables.inviteCodeUsage).values({
				inviteCodeId: inviteCode.id,
				userId,
			});

			logger.info("Organization created and invite code consumed", {
				userId,
				organizationId: organization.id,
				inviteCodeId: inviteCode.id,
			});
		});

		return c.json({
			valid: true,
			message: "Organization created successfully",
		});
	}

	// For non-authenticated users, just set the cookie
	setCookie(c, "ploy_invite_code", code, {
		path: "/",
		httpOnly: true,
		secure: process.env.NODE_ENV === "production",
		maxAge: 60 * 30,
		sameSite: "Lax",
	});

	return c.json({
		valid: true,
		message: "Invite code is valid",
	});
});
