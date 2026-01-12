import { createRoute, OpenAPIHono } from "@hono/zod-openapi";
import { z } from "zod";

import { db, tables } from "@meetploy/db";
import { logger } from "@meetploy/logger";

import type { ServerTypes } from "@/vars.js";

export const whitelistPublic = new OpenAPIHono<ServerTypes>();

const requestInviteSchema = z.object({
	email: z.string().email("Please enter a valid email address"),
});

const requestInvite = createRoute({
	method: "post",
	path: "/request",
	request: {
		body: {
			content: {
				"application/json": {
					schema: requestInviteSchema,
				},
			},
		},
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						success: z.boolean(),
						message: z.string(),
					}),
				},
			},
			description: "Invite request submitted successfully.",
		},
		400: {
			content: {
				"application/json": {
					schema: z.object({
						success: z.boolean(),
						message: z.string(),
					}),
				},
			},
			description: "Invalid request.",
		},
	},
});

whitelistPublic.openapi(requestInvite, async (c) => {
	const { email } = c.req.valid("json");

	const existingEntry = await db.query.whitelist.findFirst({
		where: {
			email,
		},
	});

	if (existingEntry) {
		return c.json({
			success: true,
			message: "You're already on the waitlist!",
		});
	}

	try {
		await db.insert(tables.whitelist).values({
			email,
		});

		logger.info("Email added to whitelist", { email });

		return c.json({
			success: true,
			message: "You've been added to the waitlist!",
		});
	} catch (error) {
		logger.error("Failed to add email to whitelist", { email, error });
		return c.json(
			{
				success: false,
				message: "Failed to submit request. Please try again.",
			},
			400,
		);
	}
});
