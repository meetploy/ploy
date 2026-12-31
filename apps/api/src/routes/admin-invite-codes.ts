import { randomInt } from "node:crypto";

import { createRoute, OpenAPIHono } from "@hono/zod-openapi";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import { lockInviteCode } from "@/lib/billing.js";
import { adminMiddleware } from "@/middleware/admin.js";
import { escapeLikePattern } from "@/utils/escape-like-pattern.js";

import { and, db, desc, eq, sql, tables, type SQL } from "@meetploy/db";

import type { ServerTypes } from "@/vars.js";

export const adminInviteCodes = new OpenAPIHono<ServerTypes>();

adminInviteCodes.use("/*", adminMiddleware);

const INVITE_CODE_DIGITS = 8;
const MAX_BULK_INVITE_CODES = 50;

const adminInviteCodeSchema = z.object({
	id: z.string(),
	code: z.string(),
	description: z.string().nullable(),
	createdAt: z.date(),
	used: z.boolean(),
	usedAt: z.date().nullable(),
	usedBy: z
		.object({
			id: z.string(),
			name: z.string().nullable(),
			email: z.string(),
		})
		.nullable(),
});

/**
 * Generated codes are numeric so they're easy to read out or type on a phone.
 * Uniqueness is enforced by the column's unique constraint rather than a
 * read-then-write check, so two concurrent bulk creates can't hand out the
 * same code.
 */
function generateInviteCode(): string {
	return String(randomInt(0, 10 ** INVITE_CODE_DIGITS)).padStart(
		INVITE_CODE_DIGITS,
		"0",
	);
}

/**
 * Returns a fresh SQL fragment on every call — drizzle mutates the AST of a
 * fragment when it is embedded, so a shared instance can't be reused across
 * several queries.
 */
function inviteCodeUsedExists(): SQL {
	return sql`EXISTS (
		SELECT 1 FROM "invite_code_usage" icu
		WHERE icu.invite_code_id = "invite_code"."id"
	)`;
}

function buildInviteCodeFilter(
	search: string | undefined,
	status: "all" | "used" | "unused",
): SQL | undefined {
	const filters: SQL[] = [];

	const trimmed = search?.trim();
	if (trimmed) {
		const pattern = `%${escapeLikePattern(trimmed.toLowerCase())}%`;
		filters.push(sql`(
			LOWER("invite_code"."code") LIKE ${pattern} ESCAPE '\\'
			OR LOWER(COALESCE("invite_code"."description", '')) LIKE ${pattern} ESCAPE '\\'
		)`);
	}

	if (status === "used") {
		filters.push(inviteCodeUsedExists());
	} else if (status === "unused") {
		filters.push(sql`NOT ${inviteCodeUsedExists()}`);
	}

	if (filters.length === 0) {
		return undefined;
	}

	return and(...filters);
}

const listInviteCodes = createRoute({
	method: "get",
	path: "/invite-codes",
	request: {
		query: z.object({
			limit: z.string().optional(),
			offset: z.string().optional(),
			search: z.string().optional(),
			status: z.enum(["all", "used", "unused"]).optional(),
		}),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						inviteCodes: z.array(adminInviteCodeSchema),
						total: z.number(),
						limit: z.number(),
						offset: z.number(),
						stats: z.object({
							total: z.number(),
							used: z.number(),
							unused: z.number(),
						}),
					}),
				},
			},
			description: "Paginated list of signup invite codes.",
		},
	},
});

adminInviteCodes.openapi(listInviteCodes, async (c) => {
	const query = c.req.valid("query");

	const limit = Math.min(
		Math.max(parseInt(query.limit ?? "25", 10) || 25, 1),
		100,
	);
	const offset = Math.max(parseInt(query.offset ?? "0", 10) || 0, 0);
	const status = query.status ?? "all";
	const filter = buildInviteCodeFilter(query.search, status);

	// A code is single-use: both the validate endpoint and the sign-up hook
	// reject a code that already has a usage row, so this join matches at most
	// one row per code.
	const [rows, [totalRow], [statsRow]] = await Promise.all([
		db
			.select({
				id: tables.inviteCode.id,
				code: tables.inviteCode.code,
				description: tables.inviteCode.description,
				createdAt: tables.inviteCode.createdAt,
				usedAt: tables.inviteCodeUsage.usedAt,
				userId: tables.user.id,
				userName: tables.user.name,
				userEmail: tables.user.email,
			})
			.from(tables.inviteCode)
			.leftJoin(
				tables.inviteCodeUsage,
				eq(tables.inviteCodeUsage.inviteCodeId, tables.inviteCode.id),
			)
			.leftJoin(tables.user, eq(tables.user.id, tables.inviteCodeUsage.userId))
			.where(filter)
			.orderBy(desc(tables.inviteCode.createdAt))
			.limit(limit)
			.offset(offset),
		db
			.select({ total: sql<number>`COUNT(*)`.mapWith(Number) })
			.from(tables.inviteCode)
			.where(filter),
		db
			.select({
				total: sql<number>`COUNT(*)`.mapWith(Number),
				used: sql<number>`COUNT(*) FILTER (WHERE ${inviteCodeUsedExists()})`.mapWith(
					Number,
				),
			})
			.from(tables.inviteCode),
	]);

	const total = statsRow?.total ?? 0;
	const used = statsRow?.used ?? 0;

	return c.json({
		inviteCodes: rows.map((row) => ({
			id: row.id,
			code: row.code,
			description: row.description,
			createdAt: row.createdAt,
			used: row.usedAt !== null,
			usedAt: row.usedAt,
			usedBy:
				row.userId && row.userEmail
					? { id: row.userId, name: row.userName, email: row.userEmail }
					: null,
		})),
		total: totalRow?.total ?? 0,
		limit,
		offset,
		stats: { total, used, unused: total - used },
	});
});

const createInviteCodesSchema = z.object({
	/** Omit to have Ploy generate the code. */
	code: z
		.string()
		.trim()
		.min(3, "Code must be at least 3 characters")
		.max(64, "Code must be at most 64 characters")
		.regex(
			/^[A-Za-z0-9._-]+$/,
			"Code may only contain letters, digits, dots, dashes and underscores",
		)
		.optional(),
	description: z.string().trim().max(255).optional(),
	/** Only valid when `code` is omitted. */
	count: z.number().int().min(1).max(MAX_BULK_INVITE_CODES).optional(),
});

const createInviteCodes = createRoute({
	method: "post",
	path: "/invite-codes",
	request: {
		body: {
			content: {
				"application/json": {
					schema: createInviteCodesSchema,
				},
			},
		},
	},
	responses: {
		201: {
			content: {
				"application/json": {
					schema: z.object({
						inviteCodes: z.array(adminInviteCodeSchema),
					}),
				},
			},
			description: "Invite codes created successfully.",
		},
		400: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
					}),
				},
			},
			description: "Invalid request.",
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

adminInviteCodes.openapi(createInviteCodes, async (c) => {
	const body = c.req.valid("json");
	const description = body.description?.trim() || null;

	if (body.code) {
		if ((body.count ?? 1) > 1) {
			throw new HTTPException(400, {
				message: "A custom code creates a single invite code",
			});
		}

		const [created] = await db
			.insert(tables.inviteCode)
			.values({ code: body.code, description })
			.onConflictDoNothing({ target: tables.inviteCode.code })
			.returning();

		if (!created) {
			throw new HTTPException(409, { message: "Invite code already exists" });
		}

		return c.json(
			{
				inviteCodes: [
					{
						id: created.id,
						code: created.code,
						description: created.description,
						createdAt: created.createdAt,
						used: false,
						usedAt: null,
						usedBy: null,
					},
				],
			},
			201,
		);
	}

	const requested = body.count ?? 1;
	const created: (typeof tables.inviteCode.$inferSelect)[] = [];

	// A collision with an existing code drops that row instead of failing the
	// statement, so the shortfall is retried with fresh codes rather than
	// losing the whole batch.
	for (let attempt = 0; attempt < 5 && created.length < requested; attempt++) {
		const candidates = new Set<string>();
		while (candidates.size < requested - created.length) {
			candidates.add(generateInviteCode());
		}

		const rows = await db
			.insert(tables.inviteCode)
			.values([...candidates].map((code) => ({ code, description })))
			.onConflictDoNothing({ target: tables.inviteCode.code })
			.returning();

		created.push(...rows);
	}

	if (created.length < requested) {
		throw new HTTPException(409, {
			message: "Could not generate enough unique invite codes, please retry",
		});
	}

	return c.json(
		{
			inviteCodes: created.map((row) => ({
				id: row.id,
				code: row.code,
				description: row.description,
				createdAt: row.createdAt,
				used: false,
				usedAt: null,
				usedBy: null,
			})),
		},
		201,
	);
});

const deleteInviteCode = createRoute({
	method: "delete",
	path: "/invite-codes/{id}",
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
		409: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
					}),
				},
			},
			description: "A used invite code cannot be deleted.",
		},
	},
});

adminInviteCodes.openapi(deleteInviteCode, async (c) => {
	const { id } = c.req.valid("param");

	await db.transaction(async (tx) => {
		await lockInviteCode(tx, id);
		const inviteCode = await tx.query.inviteCode.findFirst({
			where: { id },
			columns: { id: true },
		});
		if (!inviteCode) {
			throw new HTTPException(404, { message: "Invite code not found" });
		}

		// Deleting a used code would let the same code be created and used again.
		const usage = await tx.query.inviteCodeUsage.findFirst({
			where: { inviteCodeId: id },
			columns: { id: true },
		});
		if (usage) {
			throw new HTTPException(409, {
				message: "A used invite code cannot be deleted",
			});
		}

		await tx.delete(tables.inviteCode).where(eq(tables.inviteCode.id, id));
	});

	return c.json({ message: "Invite code deleted successfully" });
});

export default adminInviteCodes;
