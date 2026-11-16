import { createRoute, OpenAPIHono } from "@hono/zod-openapi";
import { bodyLimit } from "hono/body-limit";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import { AuthProvider, db, ProjectStatus, sql, tables } from "@meetploy/db";
import { canManageOrganization } from "@meetploy/shared";

import type { ServerTypes } from "@/vars.js";

const keySchema = z
	.string()
	.min(1)
	.max(255)
	.regex(/^[A-Z_][A-Z0-9_]*$/);
const clientIdsSchema = z
	.array(z.string().trim().min(1).max(512))
	.max(20)
	.transform((ids) => [...new Set(ids)]);
const importProviderRoute = createRoute({
	method: "post",
	path: "/{id}/auth-bindings/{authBindingId}/providers/{provider}/import-env",
	request: {
		params: z.object({
			id: z.string().min(1).max(255),
			authBindingId: z.string().min(1).max(255),
			provider: z.enum([AuthProvider.GOOGLE, AuthProvider.GITHUB]),
		}),
		body: {
			required: true,
			content: {
				"application/json": {
					schema: z.strictObject({
						clientIdKey: keySchema,
						clientSecretKey: keySchema,
						enabled: z.boolean().default(false),
						overwrite: z.boolean().default(false),
						audiences: clientIdsSchema
							.describe(
								"Native ID tokens: client IDs accepted as aud besides the imported client ID. Client IDs are public, so they are passed as values.",
							)
							.optional(),
						authorizedParties: clientIdsSchema
							.describe(
								"Google native ID tokens: client IDs accepted as azp, e.g. the iOS and Android client IDs.",
							)
							.optional(),
						requireNonce: z
							.boolean()
							.describe("Refuse native ID tokens sent without a nonce.")
							.optional(),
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
						provider: z.enum([AuthProvider.GOOGLE, AuthProvider.GITHUB]),
						enabled: z.boolean(),
						hasClientSecret: z.literal(true),
					}),
				},
			},
			description:
				"Provider credentials copied from project environment; disabled by default until callbacks are configured",
		},
		400: { description: "Invalid payload or missing/empty environment values" },
		401: { description: "Authentication required" },
		403: { description: "Organization owner or admin required" },
		404: { description: "Auth binding not found in this organization" },
		409: {
			description: "Provider already configured or auth schema not ready",
		},
		413: { description: "Payload too large" },
		503: { description: "Credential import unavailable" },
	},
});

export const organizationAuthProviderImport = new OpenAPIHono<ServerTypes>({
	defaultHook: (result, c) => {
		if (!result.success) {
			return c.json({ message: "Invalid provider import payload" }, 400);
		}
		return undefined;
	},
});
const importPath =
	"/:id/auth-bindings/:authBindingId/providers/:provider/import-env";
organizationAuthProviderImport.use(importPath, async (c, next) => {
	if (!c.get("user")) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}
	await next();
});
organizationAuthProviderImport.use(importPath, bodyLimit({ maxSize: 4096 }));

organizationAuthProviderImport.openapi(importProviderRoute, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}
	const { id, authBindingId, provider } = c.req.valid("param");
	const membership = await db.query.userOrganization.findFirst({
		where: { userId: user.id, organizationId: id },
	});
	if (!membership || !canManageOrganization(membership.role)) {
		throw new HTTPException(403, {
			message: "Only owners and admins can import provider credentials",
		});
	}
	const binding = await db.query.projectAuthBinding.findFirst({
		where: { id: authBindingId },
		columns: {
			projectId: true,
			schemaReady: true,
			passwordEnabled: true,
			passkeyEnabled: true,
			magicLinkEnabled: true,
			emailCodeEnabled: true,
		},
		with: { providers: { columns: { provider: true, enabled: true } } },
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
	const {
		clientIdKey,
		clientSecretKey,
		enabled,
		overwrite,
		audiences,
		authorizedParties,
		requireNonce,
	} = c.req.valid("json");
	if (provider !== AuthProvider.GOOGLE && authorizedParties?.length) {
		throw new HTTPException(400, {
			message: "Authorized parties only apply to Google sign-in",
		});
	}
	const nativeSettings = {
		...(audiences === undefined ? {} : { audiences }),
		...(authorizedParties === undefined ? {} : { authorizedParties }),
		...(requireNonce === undefined ? {} : { requireNonce }),
	};
	// Client IDs are publicly readable; never copy an arbitrary secret into one.
	const prefix = provider.toUpperCase();
	if (
		clientIdKey !== `${prefix}_CLIENT_ID` ||
		clientSecretKey !== `${prefix}_CLIENT_SECRET`
	) {
		throw new HTTPException(400, {
			message:
				"Only the selected provider's standard environment keys can be imported",
		});
	}
	if (
		overwrite &&
		!enabled &&
		binding.providers.some((row) => row.provider === provider && row.enabled) &&
		!binding.passwordEnabled &&
		!binding.passkeyEnabled &&
		!binding.magicLinkEnabled &&
		!binding.emailCodeEnabled &&
		!binding.providers.some((row) => row.provider !== provider && row.enabled)
	) {
		throw new HTTPException(400, {
			message: "Enable at least one sign-in method",
		});
	}
	try {
		// Use the same project environment source as production builds, but
		// reject duplicate keys rather than copying an ambiguous credential.
		// There is no preview/deployment/other-project source in this operation.
		// Drizzle decrypts environment_variable.value on read and re-encrypts the
		// secret using project_auth_provider.client_secret's context on write.
		const variables = await db.query.environmentVariable.findMany({
			where: {
				projectId: { eq: binding.projectId },
				key: { in: [clientIdKey, clientSecretKey] },
			},
			columns: { key: true, value: true },
		});
		const values = new Map(
			variables.map((variable) => [variable.key, variable.value]),
		);
		if (values.size !== variables.length) {
			throw new HTTPException(400, {
				message: "Project environment values are ambiguous",
			});
		}
		const clientId = values.get(clientIdKey);
		const clientSecret = values.get(clientSecretKey);
		if (!clientId?.trim() || !clientSecret?.trim()) {
			throw new HTTPException(400, {
				message: "Required project environment values are missing or empty",
			});
		}
		const credentials = tables.projectAuthProvider;
		// Guard the conflict atomically: concurrent imports must not overwrite
		// credentials without explicit permission. Never read credentials back.
		const written = await db
			.insert(credentials)
			.values({
				authBindingId,
				provider,
				enabled,
				clientId,
				clientSecret,
				...nativeSettings,
			})
			.onConflictDoUpdate({
				target: [credentials.authBindingId, credentials.provider],
				set: { enabled, clientId, clientSecret, ...nativeSettings },
				// Conservatively reject every existing row unless overwrite is explicit.
				setWhere: overwrite ? undefined : sql`false`,
			})
			.returning({ id: credentials.id });
		if (written.length === 0) {
			throw new HTTPException(409, {
				message:
					"Provider credentials already configured; explicit overwrite required",
			});
		}
	} catch (error) {
		if (error instanceof HTTPException) {
			throw error;
		}
		// Database errors can contain SQL parameters; never propagate or log them.
		throw new HTTPException(503, {
			message: "Provider credential import unavailable",
		});
	}
	return c.json({ provider, enabled, hasClientSecret: true as const }, 200);
});
