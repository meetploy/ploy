import { createRoute, OpenAPIHono } from "@hono/zod-openapi";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import { adminMiddleware } from "@/middleware/admin.js";

import { db, eq, tables } from "@meetploy/db";

import type { ServerTypes } from "@/vars.js";

export const inviteCodes = new OpenAPIHono<ServerTypes>();

// Minting signup codes is an instance-level action, not a per-user one. The
// public `/invite-codes/validate` route is mounted separately and stays open.
inviteCodes.use("/*", adminMiddleware);

const inviteCodeSchema = z.object({
	id: z.string(),
	code: z.string(),
	description: z.string().nullable(),
	createdAt: z.date(),
	updatedAt: z.date(),
});

const createInviteCodeSchema = z.object({
	code: z.string().min(3, "Code must be at least 3 characters").optional(),
	description: z.string().optional(),
});

const createInviteCode = createRoute({
	method: "post",
	path: "/",
	request: {
		body: {
			content: {
				"application/json": {
					schema: createInviteCodeSchema,
				},
			},
		},
	},
	responses: {
		201: {
			content: {
				"application/json": {
					schema: z.object({
						inviteCode: inviteCodeSchema.openapi({}),
						message: z.string(),
					}),
				},
			},
			description: "Invite code created successfully.",
		},
		401: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
					}),
				},
			},
			description: "Unauthorized.",
		},
		409: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
					}),
				},
			},
			description: "Invite code already exists.",
		},
	},
});

inviteCodes.openapi(createInviteCode, async (c) => {
	const authUser = c.get("user");

	if (!authUser) {
		throw new HTTPException(401, {
			message: "Unauthorized",
		});
	}

	const data = c.req.valid("json");

	const generateCode = () => {
		const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
		let result = "";
		for (let i = 0; i < 8; i++) {
			result += chars.charAt(Math.floor(Math.random() * chars.length));
		}
		return result;
	};

	const code = data.code || generateCode();

	const existing = await db.query.inviteCode.findFirst({
		where: {
			code,
		},
	});

	if (existing) {
		throw new HTTPException(409, {
			message: "Invite code already exists",
		});
	}

	const [inviteCode] = await db
		.insert(tables.inviteCode)
		.values({
			code,
			description: data.description ?? null,
		})
		.returning();

	return c.json(
		{
			inviteCode: {
				id: inviteCode.id,
				code: inviteCode.code,
				description: inviteCode.description,
				createdAt: inviteCode.createdAt,
				updatedAt: inviteCode.updatedAt,
			},
			message: "Invite code created successfully",
		},
		201,
	);
});

const listInviteCodes = createRoute({
	method: "get",
	path: "/",
	request: {},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						inviteCodes: z.array(inviteCodeSchema.openapi({})),
					}),
				},
			},
			description: "List of invite codes.",
		},
	},
});

inviteCodes.openapi(listInviteCodes, async (c) => {
	const authUser = c.get("user");

	if (!authUser) {
		throw new HTTPException(401, {
			message: "Unauthorized",
		});
	}

	const codes = await db.query.inviteCode.findMany({
		orderBy: (inviteCode, { desc }) => [desc(inviteCode.createdAt)],
	});

	return c.json({
		inviteCodes: codes.map((code) => ({
			id: code.id,
			code: code.code,
			description: code.description,
			createdAt: code.createdAt,
			updatedAt: code.updatedAt,
		})),
	});
});

const deleteInviteCode = createRoute({
	method: "delete",
	path: "/{id}",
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
						message: z.string(),
					}),
				},
			},
			description: "Invite code deleted successfully.",
		},
		401: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
					}),
				},
			},
			description: "Unauthorized.",
		},
		404: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
					}),
				},
			},
			description: "Invite code not found.",
		},
	},
});

inviteCodes.openapi(deleteInviteCode, async (c) => {
	const authUser = c.get("user");

	if (!authUser) {
		throw new HTTPException(401, {
			message: "Unauthorized",
		});
	}

	const { id } = c.req.param();

	const inviteCode = await db.query.inviteCode.findFirst({
		where: {
			id,
		},
	});

	if (!inviteCode) {
		throw new HTTPException(404, {
			message: "Invite code not found",
		});
	}

	await db.delete(tables.inviteCode).where(eq(tables.inviteCode.id, id));

	return c.json({
		message: "Invite code deleted successfully",
	});
});
