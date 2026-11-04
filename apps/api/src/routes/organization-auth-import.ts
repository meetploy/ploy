import { randomUUID } from "node:crypto";

import { createRoute, OpenAPIHono } from "@hono/zod-openapi";
import { bodyLimit } from "hono/body-limit";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import { postToDbService } from "@/lib/db-service-client.js";

import { db, ProjectStatus } from "@meetploy/db";
import { canManageOrganization } from "@meetploy/shared";
import {
	AUTH_PROVIDER_IDS,
	normalizeImportedPasswordHash,
	PLOY_AUTH_TABLES,
} from "@meetploy/tools/auth";

import type { ServerTypes } from "@/vars.js";

const emailSchema = z.string().trim().toLowerCase().pipe(z.email().max(254));
const identifierSchema = z
	.string()
	.min(1)
	.max(255)
	.regex(/^[^\s\p{Cc}]+$/u);
const importUserSchema = z
	.strictObject({
		id: identifierSchema,
		email: emailSchema,
		emailVerified: z.boolean(),
		passwordHash: z.string().min(1).max(1024).optional(),
		passwordHashFormat: z.enum(["ploy", "better-auth"]).optional(),
		identities: z
			.array(
				z.strictObject({
					provider: z.enum(AUTH_PROVIDER_IDS),
					providerUserId: identifierSchema,
					email: emailSchema.optional(),
					emailVerified: z.boolean().optional(),
				}),
			)
			.max(3)
			.optional(),
	})
	.refine(
		(user) => !user.passwordHashFormat || user.passwordHash !== undefined,
		{
			message: "passwordHashFormat requires passwordHash",
		},
	);

const importUsersRoute = createRoute({
	method: "post",
	path: "/{id}/auth-bindings/{authBindingId}/users/import",
	request: {
		params: z.object({ id: identifierSchema, authBindingId: identifierSchema }),
		body: {
			required: true,
			content: {
				"application/json": {
					schema: z.strictObject({
						users: z.array(importUserSchema).min(1).max(100),
					}),
				},
			},
		},
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({ imported: z.number().int() }),
				},
			},
			description:
				"Users imported atomically; no sessions or tokens are migrated",
		},
		400: { description: "Invalid import payload or password hash" },
		401: { description: "Authentication required" },
		403: { description: "Organization owner or admin required" },
		404: { description: "Auth binding not found in this organization" },
		409: { description: "User or identity conflict, or auth schema not ready" },
		413: { description: "Import payload too large" },
		503: { description: "Import database unavailable" },
	},
});

export const organizationAuthImport = new OpenAPIHono<ServerTypes>({
	defaultHook: (result, c) => {
		if (!result.success) {
			return c.json({ message: "Invalid user import payload" }, 400);
		}
		return undefined;
	},
});

organizationAuthImport.use(
	"/:id/auth-bindings/:authBindingId/users/import",
	async (c, next) => {
		if (!c.get("user")) {
			throw new HTTPException(401, { message: "Unauthorized" });
		}
		await next();
	},
);
organizationAuthImport.use(
	"/:id/auth-bindings/:authBindingId/users/import",
	bodyLimit({ maxSize: 512 * 1024 }),
);

interface Statement {
	query: string;
	params: unknown[];
}

/** Keep every statement below the DB service's 100 bound-parameter limit. */
function insertStatements(
	table: string,
	columns: string[],
	rows: unknown[][],
): Statement[] {
	const size = Math.floor(100 / columns.length);
	const statements: Statement[] = [];
	for (let offset = 0; offset < rows.length; offset += size) {
		const chunk = rows.slice(offset, offset + size);
		statements.push({
			query: `INSERT INTO ${table} (${columns.join(", ")}) VALUES ${chunk.map(() => `(${columns.map(() => "?").join(", ")})`).join(", ")}`,
			params: chunk.flat(),
		});
	}
	return statements;
}

organizationAuthImport.openapi(importUsersRoute, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}
	const { id, authBindingId } = c.req.valid("param");
	const membership = await db.query.userOrganization.findFirst({
		where: { userId: user.id, organizationId: id },
	});
	if (!membership || !canManageOrganization(membership.role)) {
		throw new HTTPException(403, {
			message: "Only owners and admins can import users",
		});
	}
	const binding = await db.query.projectAuthBinding.findFirst({
		where: { id: authBindingId },
		columns: { projectId: true, databaseId: true, schemaReady: true },
	});
	const project = binding
		? await db.query.project.findFirst({
				where: {
					id: binding.projectId,
					organizationId: id,
					status: { ne: ProjectStatus.DELETED },
				},
				columns: { id: true },
			})
		: undefined;
	if (!binding || !project) {
		throw new HTTPException(404, { message: "Auth binding not found" });
	}
	if (!binding.schemaReady) {
		throw new HTTPException(409, { message: "Auth schema is not ready" });
	}

	const { users } = c.req.valid("json");
	const ids = new Set<string>();
	const emails = new Set<string>();
	const identities = new Set<string>();
	const userRows: unknown[][] = [];
	const identityRows: unknown[][] = [];
	for (const imported of users) {
		if (ids.has(imported.id) || emails.has(imported.email)) {
			throw new HTTPException(409, {
				message: "User or identity already exists",
			});
		}
		ids.add(imported.id);
		emails.add(imported.email);
		let passwordHash = "";
		if (imported.passwordHash !== undefined) {
			try {
				passwordHash = normalizeImportedPasswordHash(
					imported.passwordHash,
					imported.passwordHashFormat ?? "ploy",
				);
			} catch {
				throw new HTTPException(400, {
					message: "Invalid imported password hash",
				});
			}
		}
		userRows.push([
			imported.id,
			imported.email,
			Number(imported.emailVerified),
			passwordHash,
		]);
		for (const identity of imported.identities ?? []) {
			const key = JSON.stringify([identity.provider, identity.providerUserId]);
			if (identities.has(key)) {
				throw new HTTPException(409, {
					message: "User or identity already exists",
				});
			}
			identities.add(key);
			identityRows.push([
				randomUUID(),
				imported.id,
				identity.provider,
				identity.providerUserId,
				identity.email ?? null,
				Number(identity.emailVerified ?? false),
			]);
		}
	}
	const statements = [
		...insertStatements(
			PLOY_AUTH_TABLES.users,
			["id", "email", "email_verified", "password_hash"],
			userRows,
		),
		...insertStatements(
			PLOY_AUTH_TABLES.identities,
			[
				"id",
				"user_id",
				"provider",
				"provider_user_id",
				"email",
				"email_verified",
			],
			identityRows,
		),
	];
	// The DB service's batch method runs all statements in one transaction.
	let response: Response;
	let result: unknown;
	try {
		response = await postToDbService(
			{
				databaseId: binding.databaseId,
				organizationId: id,
				method: "batch",
				statements,
			},
			{
				databaseId: binding.databaseId,
				operation: "import auth users",
				method: "batch",
			},
		);
		result = await response.json();
	} catch {
		throw new HTTPException(503, { message: "User import unavailable" });
	}
	const results = Array.isArray(result) ? result : [result];
	if (
		!response.ok ||
		results.some(
			(row: unknown) =>
				!row ||
				typeof row !== "object" ||
				!("success" in row) ||
				row.success !== true,
		)
	) {
		const conflict = results.some(
			(row: unknown) =>
				row &&
				typeof row === "object" &&
				"error" in row &&
				typeof row.error === "string" &&
				/(?:UNIQUE|PRIMARY KEY) constraint failed|SQLITE_CONSTRAINT_(?:UNIQUE|PRIMARYKEY)/i.test(
					row.error,
				),
		);
		if (conflict) {
			throw new HTTPException(409, {
				message: "User or identity already exists",
			});
		}
		throw new HTTPException(503, { message: "User import unavailable" });
	}
	if (!Array.isArray(result) || result.length !== statements.length) {
		throw new HTTPException(503, { message: "User import unavailable" });
	}
	return c.json({ imported: users.length }, 200);
});
