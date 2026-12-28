import { createRoute, OpenAPIHono } from "@hono/zod-openapi";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import { postToDbService } from "@/lib/db-service-client.js";
import {
	buildProjectUrls,
	getVerifiedDomains,
	toPublicUrl,
} from "@/utils/deployment-urls.js";

import {
	db,
	DeploymentStatus,
	EmailAccessStatus,
	ProjectStatus,
	RequestLogs,
} from "@meetploy/db";
import { EmailError } from "@meetploy/email";
import { logger } from "@meetploy/logger";
import {
	authAppName,
	canManageOrganization,
	getClientIp,
} from "@meetploy/shared";
import {
	hashedAuthRateLimiter,
	redisAuthRateLimiter,
	sendAuthAfterHook,
} from "@meetploy/tools";
import {
	AuthHttpError,
	listAuthUsersForAdmin,
	listSignInRecordsForAdmin,
	markEmailVerifiedAsAdmin,
	PLOY_AUTH_TABLES,
	sendVerificationEmailAsAdmin,
	signInRecordsKeptFrom,
	type AuthRuntime,
	type AuthStore,
} from "@meetploy/tools/auth";
import {
	authEmailSender,
	loadAuthEmailContext,
	logAuthEmailError,
} from "@meetploy/tools/auth-email-sender";

import type { ServerTypes } from "@/vars.js";
import type { Context } from "hono";

const identifierSchema = z
	.string()
	.min(1)
	.max(255)
	.regex(/^[^\s\p{Cc}]+$/u);

const bindingParams = z.object({
	id: identifierSchema,
	authBindingId: identifierSchema,
});
const userParams = bindingParams.extend({ userId: identifierSchema });

const authUserSchema = z.object({
	id: z.string(),
	email: z.string(),
	emailVerified: z.boolean(),
	createdAt: z.string(),
	screeningExempt: z
		.boolean()
		.describe(
			"An admin resent the verification email or verified the address, so sign-up screening no longer refuses this user.",
		),
	signInMethods: z
		.array(z.string())
		.describe("password, passkey, or a social provider such as google"),
});

const messageSchema = z.object({ message: z.string() });
const errorResponses = {
	401: { description: "Authentication required" },
	403: {
		content: { "application/json": { schema: messageSchema } },
		description: "Organization owner or admin required",
	},
	404: {
		content: { "application/json": { schema: messageSchema } },
		description: "Auth binding or user not found",
	},
	409: {
		content: { "application/json": { schema: messageSchema } },
		description: "Auth schema not ready",
	},
	503: {
		content: { "application/json": { schema: messageSchema } },
		description: "Auth database unavailable",
	},
} as const;

const listUsersRoute = createRoute({
	method: "get",
	path: "/{id}/auth-bindings/{authBindingId}/users",
	request: {
		params: bindingParams,
		query: z.object({
			search: z
				.string()
				.trim()
				.max(254)
				.optional()
				.describe("Only users whose email contains this text"),
			limit: z.coerce.number().int().min(1).max(100).default(25),
			offset: z.coerce.number().int().min(0).max(1_000_000).default(0),
		}),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						users: z.array(authUserSchema),
						hasMore: z.boolean(),
						emailUnavailableReason: z
							.string()
							.nullable()
							.describe(
								"Why the project cannot send verification emails; null when it can.",
							),
					}),
				},
			},
			description: "The project's auth users, newest first",
		},
		...errorResponses,
	},
});

const listSignInRecordsRoute = createRoute({
	method: "get",
	path: "/{id}/auth-bindings/{authBindingId}/sign-in-records",
	request: {
		params: bindingParams,
		query: z.object({
			userId: identifierSchema
				.optional()
				.describe("Only sign-ins of this auth user"),
			limit: z.coerce.number().int().min(1).max(100).default(25),
			offset: z.coerce.number().int().min(0).max(1_000_000).default(0),
		}),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						enabled: z
							.boolean()
							.describe("Whether the project keeps sign-in records."),
						records: z.array(
							z.object({
								id: z.string(),
								userId: z.string(),
								email: z.string(),
								createdAt: z.string(),
								address: z.string().nullable().describe("IP address"),
								browser: z
									.string()
									.nullable()
									.describe("Browser and system, e.g. Chrome on macOS"),
								method: z
									.string()
									.describe(
										"password, passkey, magic_link, email_code, oauth, or server",
									),
								provider: z
									.string()
									.nullable()
									.describe("Social provider of an oauth sign-in"),
								result: z
									.enum(["success", "failed", "refused"])
									.describe(
										"failed: wrong password, code or passkey. refused: email not verified, or refused by a hook.",
									),
							}),
						),
						hasMore: z.boolean(),
					}),
				},
			},
			description: "Sign-ins of the project's users, newest first",
		},
		...errorResponses,
	},
});

const resendVerificationRoute = createRoute({
	method: "post",
	path: "/{id}/auth-bindings/{authBindingId}/users/{userId}/verification-email",
	request: { params: userParams },
	responses: {
		200: {
			content: { "application/json": { schema: messageSchema } },
			description:
				"Verification email sent; the user is exempt from sign-up screening",
		},
		400: {
			content: { "application/json": { schema: messageSchema } },
			description: "Already verified, or the project cannot send email",
		},
		429: {
			content: { "application/json": { schema: messageSchema } },
			description: "Too many emails to this address",
		},
		...errorResponses,
	},
});

const markVerifiedRoute = createRoute({
	method: "post",
	path: "/{id}/auth-bindings/{authBindingId}/users/{userId}/verify",
	request: { params: userParams },
	responses: {
		200: {
			content: { "application/json": { schema: messageSchema } },
			description: "Email marked verified",
		},
		400: {
			content: { "application/json": { schema: messageSchema } },
			description: "Already verified",
		},
		...errorResponses,
	},
});

export const organizationAuthUsers = new OpenAPIHono<ServerTypes>();

/** Runs a statement on the binding's auth database through the DB service. */
function authDatabaseStore(
	databaseId: string,
	organizationId: string,
): AuthStore {
	const run = async <T>(
		method: "prepare" | "exec",
		query: string,
		params?: unknown[],
	): Promise<T[]> => {
		const response = await postToDbService(
			{ databaseId, organizationId, method, query, params },
			{ databaseId, operation: "manage auth users", method, query },
		);
		const result = (await response.json()) as
			| { success: true; results?: T[] }
			| { success: false; error?: string };
		if (!response.ok || !result.success) {
			throw new Error(
				`Auth database request failed: ${"error" in result ? (result.error ?? "") : String(response.status)}`,
			);
		}
		return result.results ?? [];
	};
	return {
		query: (sql, params) => run("prepare", sql, params),
		execute: async (sql, params) => {
			await run("prepare", sql, params);
		},
		exec: async (sql) => {
			await run("exec", sql);
		},
	};
}

/**
 * The auth runtime for admin actions on a binding: the production origin
 * builds the email links, and after hooks go to the live production
 * deployment.
 */
async function adminAuthRuntime(
	c: Context<ServerTypes>,
	organizationId: string,
	authBindingId: string,
	manage: boolean,
): Promise<{
	rt: AuthRuntime;
	projectId: string;
	emailUnavailableReason: string | null;
	signInRecordsSince: Date | null;
}> {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}
	const membership = await db.query.userOrganization.findFirst({
		where: { userId: user.id, organizationId },
	});
	if (!membership || (manage && !canManageOrganization(membership.role))) {
		throw new HTTPException(403, {
			message: manage
				? "Only owners and admins can manage auth users"
				: "You do not have access to this organization",
		});
	}
	const binding = await db.query.projectAuthBinding.findFirst({
		where: { id: authBindingId },
		with: {
			emailDomain: {
				columns: { organizationId: true, domain: true, status: true },
			},
		},
	});
	const project = binding
		? await db.query.project.findFirst({
				where: {
					id: binding.projectId,
					organizationId,
					status: { ne: ProjectStatus.DELETED },
				},
				columns: {
					id: true,
					name: true,
					deploymentUrl: true,
					requestLogs: true,
				},
				with: { repository: { columns: { defaultBranch: true } } },
			})
		: undefined;
	if (!binding || !project) {
		throw new HTTPException(404, { message: "Auth binding not found" });
	}
	if (!binding.schemaReady) {
		throw new HTTPException(409, { message: "Auth schema is not ready" });
	}

	const anonymous = project.requestLogs === RequestLogs.OFF;
	const defaultBranch = project.repository?.defaultBranch ?? null;
	const [customDomain] = defaultBranch
		? await getVerifiedDomains(project.id, defaultBranch)
		: [];
	const origin = customDomain
		? toPublicUrl(customDomain)
		: buildProjectUrls(project.deploymentUrl, []).production;

	const emailContext = await loadAuthEmailContext(organizationId);
	const email = authEmailSender({
		organizationId,
		projectId: project.id,
		projectName: project.name,
		...emailContext,
		binding: {
			emailFromLocalPart: binding.emailFromLocalPart,
			emailFromName: binding.emailFromName,
			emailDomain: binding.emailDomain ?? null,
		},
	});
	const emailUnavailableReason = email
		? null
		: emailContext.emailAccessStatus === EmailAccessStatus.APPROVED
			? "The organization has no verified sending domain for auth emails."
			: "Email isn't enabled for this organization yet.";

	const deployment =
		binding.hooksEnabled && defaultBranch
			? await db.query.deployment.findFirst({
					where: {
						projectId: project.id,
						branch: defaultBranch,
						status: DeploymentStatus.SUCCESS,
					},
					orderBy: { createdAt: "desc" },
					columns: { id: true },
				})
			: undefined;
	const hookTarget = deployment
		? {
				projectId: project.id,
				deploymentId: deployment.id,
				host: new URL(origin).host,
			}
		: null;

	return {
		projectId: project.id,
		emailUnavailableReason,
		signInRecordsSince: binding.signInRecordsSince,
		rt: {
			scope: project.id,
			anonymous,
			store: authDatabaseStore(binding.databaseId, organizationId),
			schemaKey: binding.databaseId,
			tables: PLOY_AUTH_TABLES,
			secret: binding.jwtSecret,
			settings: {
				passwordEnabled: binding.passwordEnabled,
				passkeyEnabled: binding.passkeyEnabled,
				magicLinkEnabled: binding.magicLinkEnabled,
				emailCodeEnabled: binding.emailCodeEnabled,
				allowSignups: binding.allowSignups,
				requireName: binding.requireName,
				sessionExpiry: binding.sessionExpiry,
				requireEmailVerification: binding.requireEmailVerification,
				verificationLinkSameBrowser: binding.verificationLinkSameBrowser,
				providers: {},
				emailTemplates: binding.emailTemplates,
			},
			authBaseUrl: `${origin}/_ploy/auth`,
			appOrigin: origin,
			isAllowedAppOrigin: (candidate) => candidate === origin,
			clientIp: getClientIp(c.req.raw.headers, process.env),
			secureCookies: origin.startsWith("https:"),
			rateLimiter: anonymous
				? hashedAuthRateLimiter(binding.jwtSecret)
				: redisAuthRateLimiter,
			rpName: authAppName(binding.displayName, project.name),
			email,
			onEmailError: logAuthEmailError(project.id),
			hooks: hookTarget
				? {
						before: () => Promise.resolve({ allow: true, message: null }),
						after: (name, event) => sendAuthAfterHook(hookTarget, name, event),
					}
				: null,
		},
	};
}

/** Maps auth database outages to 503 and rate limits to 429. */
async function authDatabaseCall<T>(call: () => Promise<T>): Promise<T> {
	try {
		return await call();
	} catch (error) {
		if (error instanceof AuthHttpError && error.status === 429) {
			throw new HTTPException(429, {
				message:
					"Too many emails were sent to this address recently. Try again later.",
			});
		}
		if (error instanceof HTTPException) {
			throw error;
		}
		if (error instanceof EmailError) {
			throw new HTTPException(503, {
				message: "The verification email could not be sent. Try again later.",
			});
		}
		logger.warn("Auth user management failed", {
			error: error instanceof Error ? error.message : String(error),
		});
		throw new HTTPException(503, {
			message: "The auth database is unavailable. Try again later.",
		});
	}
}

function auditAuthUserAction(
	c: Context<ServerTypes>,
	action: string,
	details: Record<string, string>,
): void {
	logger.info("Auth user admin action", {
		action,
		actorUserId: c.get("user")?.id,
		...details,
	});
}

organizationAuthUsers.openapi(listUsersRoute, async (c) => {
	const { id, authBindingId } = c.req.valid("param");
	const { search, limit, offset } = c.req.valid("query");
	const { rt, emailUnavailableReason } = await adminAuthRuntime(
		c,
		id,
		authBindingId,
		false,
	);
	const page = await authDatabaseCall(() =>
		listAuthUsersForAdmin(rt, { search, limit, offset }),
	);
	return c.json({ ...page, emailUnavailableReason }, 200);
});

organizationAuthUsers.openapi(listSignInRecordsRoute, async (c) => {
	const { id, authBindingId } = c.req.valid("param");
	const { userId, limit, offset } = c.req.valid("query");
	const { rt, projectId, signInRecordsSince } = await adminAuthRuntime(
		c,
		id,
		authBindingId,
		true,
	);
	if (!signInRecordsSince) {
		return c.json({ enabled: false, records: [], hasMore: false }, 200);
	}
	const page = await authDatabaseCall(() =>
		listSignInRecordsForAdmin(rt, {
			keptFrom: signInRecordsKeptFrom(signInRecordsSince),
			userId,
			limit,
			offset,
		}),
	);
	auditAuthUserAction(c, "read_sign_in_records", {
		organizationId: id,
		projectId,
		authBindingId,
		...(userId ? { authUserId: userId } : {}),
	});
	return c.json({ enabled: true, ...page }, 200);
});

organizationAuthUsers.openapi(resendVerificationRoute, async (c) => {
	const { id, authBindingId, userId } = c.req.valid("param");
	const { rt, projectId, emailUnavailableReason } = await adminAuthRuntime(
		c,
		id,
		authBindingId,
		true,
	);
	const result = await authDatabaseCall(() =>
		sendVerificationEmailAsAdmin(rt, userId),
	);
	if (result === "not_found") {
		throw new HTTPException(404, { message: "User not found" });
	}
	if (result === "already_verified") {
		throw new HTTPException(400, {
			message: "This user's email is already verified",
		});
	}
	if (result === "email_unavailable") {
		throw new HTTPException(400, {
			message:
				emailUnavailableReason ?? "This project cannot send auth emails.",
		});
	}
	auditAuthUserAction(c, "resend_verification_email", {
		organizationId: id,
		projectId,
		authBindingId,
		authUserId: userId,
	});
	return c.json({ message: "Verification email sent" }, 200);
});

organizationAuthUsers.openapi(markVerifiedRoute, async (c) => {
	const { id, authBindingId, userId } = c.req.valid("param");
	const { rt, projectId } = await adminAuthRuntime(c, id, authBindingId, true);
	const result = await authDatabaseCall(() =>
		markEmailVerifiedAsAdmin(rt, userId),
	);
	if (result === "not_found") {
		throw new HTTPException(404, { message: "User not found" });
	}
	if (result === "already_verified") {
		throw new HTTPException(400, {
			message: "This user's email is already verified",
		});
	}
	auditAuthUserAction(c, "mark_email_verified", {
		organizationId: id,
		projectId,
		authBindingId,
		authUserId: userId,
	});
	return c.json({ message: "Email marked verified" }, 200);
});
