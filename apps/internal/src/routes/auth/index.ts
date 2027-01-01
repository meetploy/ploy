import { HTTPException } from "hono/http-exception";

import { resolveAuthAnalyticsRuntime } from "@/services/analytics-identity.js";
import { canUseProductionAuth } from "@/services/auth-access.js";
import { dbService } from "@/services/db.js";

import {
	db,
	EmailDomainKind,
	EmailDomainStatus,
	RequestLogs,
} from "@meetploy/db";
import { setDiagnosticOrganization } from "@meetploy/instrumentation";
import { logger, requestLogMode } from "@meetploy/logger";
import { authAppName } from "@meetploy/shared";
import {
	countSignInAttempt,
	deploymentAuthHookCall,
	hashedAuthRateLimiter,
	redisAuthRateLimiter,
	projectCookieDomainError,
	recordAuthHookFailure,
	sendAuthAfterHook,
	type AuthHookTarget,
} from "@meetploy/tools";
import {
	createAuthHooks,
	createAuthRoutes,
	isHostWithinDomain,
	isOriginWithinCookieDomain,
	PLOY_AUTH_TABLES,
	type AuthHooksRuntime,
	type AuthRuntime,
	type AuthSettings,
	type AuthStore,
} from "@meetploy/tools/auth";
import {
	authEmailSender,
	logAuthEmailError,
} from "@meetploy/tools/auth-email-sender";
import {
	cachedBlockedEmailDomains,
	isAbusiveIp,
	isDisposableEmailDomainOrMailHost,
	turnstileChallenge,
} from "@meetploy/tools/signup-screening";

import type { Context } from "hono";

export function databaseStore(databaseId: string): AuthStore {
	return {
		query: (sql, params) => dbService.query(databaseId, sql, params),
		execute: (sql, params) => dbService.execute(databaseId, sql, params),
		executeRepeatable: (sql, params) =>
			dbService.executeRepeatable(databaseId, sql, params),
		exec: (sql) => dbService.exec(databaseId, sql),
	};
}

/** The handler forwards the browser-facing origin; accept only a bare origin. */
export function parsePublicOrigin(raw: string | undefined): string | null {
	if (!raw) {
		return null;
	}
	try {
		const url = new URL(raw);
		if (url.protocol !== "https:" && url.protocol !== "http:") {
			return null;
		}
		return url.origin;
	} catch {
		return null;
	}
}

/** Revalidate even without a public origin: binding calls must reject sessions issued for a domain that has lost trust. */
async function validatedCookieDomain(input: {
	cookieDomain: string | null;
	projectId: string;
	organizationId: string;
}): Promise<string | null> {
	const { cookieDomain } = input;
	if (!cookieDomain) {
		return null;
	}
	const reason = await projectCookieDomainError({
		domain: cookieDomain,
		projectId: input.projectId,
		organizationId: input.organizationId,
	});
	if (reason) {
		logger.warn("Ignoring auth cookie domain", {
			projectId: input.projectId,
			cookieDomain,
			reason,
		});
		return null;
	}
	return cookieDomain;
}

/**
 * Runs the deployment's `auth` hooks. Before hooks are called while the user
 * waits; after hooks are stored first and retried for about two days.
 */
export function deploymentAuthHooks(target: AuthHookTarget): AuthHooksRuntime {
	const hooks = createAuthHooks({
		call: deploymentAuthHookCall(target),
		onError: (error, attempt) => {
			logger.warn("Auth hook failed", {
				projectId: target.projectId,
				deploymentId: target.deploymentId,
				hook: error.hook,
				attempt,
				error: error.message,
			});
			void recordAuthHookFailure(target, error.hook, error.message, {
				attempt,
			});
		},
	});
	return {
		before: hooks.before,
		after: (name, event) => sendAuthAfterHook(target, name, event),
	};
}

async function resolveRuntime(c: Context): Promise<AuthRuntime> {
	const projectId = c.req.param("projectId") ?? "";
	const deploymentId = c.req.param("deploymentId") ?? "";
	const deployment = await db.query.deployment.findFirst({
		where: { id: deploymentId, projectId },
		columns: { id: true, branch: true, sourceVerified: true },
		with: {
			project: {
				columns: {
					organizationId: true,
					name: true,
					deploymentUrl: true,
					requestLogs: true,
				},
				with: {
					repository: { columns: { defaultBranch: true } },
					organization: {
						columns: { id: true },
						with: {
							emailAccess: { columns: { status: true } },
							emailDomains: {
								where: {
									kind: EmailDomainKind.PLATFORM,
									status: EmailDomainStatus.VERIFIED,
								},
								columns: { domain: true },
								limit: 1,
							},
						},
					},
				},
			},
		},
	});
	if (!deployment?.project) {
		throw new HTTPException(404, { message: "Deployment not found" });
	}
	// Check source trust here too: direct callers bypass binding resolution.
	const defaultBranch = deployment.project.repository?.defaultBranch;
	if (
		!defaultBranch ||
		!deployment.branch ||
		(deployment.branch !== defaultBranch && !deployment.sourceVerified)
	) {
		throw new HTTPException(404, { message: "Auth binding not found" });
	}
	setDiagnosticOrganization(c, deployment.project.organizationId);
	// The handler also says "off" while it cannot read the setting.
	const anonymous =
		deployment.project.requestLogs === RequestLogs.OFF ||
		requestLogMode() === "off";

	const binding = await db.query.projectAuthBinding.findFirst({
		where: { projectId },
		with: {
			providers: true,
			emailDomain: {
				columns: { organizationId: true, domain: true, status: true },
			},
		},
	});
	if (!binding || !canUseProductionAuth(deployment, defaultBranch, binding)) {
		throw new HTTPException(404, { message: "Auth binding not found" });
	}

	const providers: AuthSettings["providers"] = {};
	for (const provider of binding.providers) {
		if (provider.enabled) {
			providers[provider.provider] = {
				clientId: provider.clientId,
				clientSecret: provider.clientSecret,
				teamId: provider.teamId,
				keyId: provider.keyId,
				scopes: provider.scopes,
				audiences: provider.audiences,
				authorizedParties: provider.authorizedParties,
				requireNonce: provider.requireNonce,
			};
		}
	}

	const origin = parsePublicOrigin(c.req.header("X-Ploy-Public-Origin"));
	const trustedCookieDomain = await validatedCookieDomain({
		cookieDomain: binding.cookieDomain,
		projectId,
		organizationId: deployment.project.organizationId,
	});
	const cookieDomain =
		trustedCookieDomain &&
		origin &&
		isHostWithinDomain(new URL(origin).hostname, trustedCookieDomain)
			? trustedCookieDomain
			: null;
	return {
		scope: projectId,
		anonymous,
		analytics:
			!anonymous && c.req.path.includes("/auth/analytics/")
				? await resolveAuthAnalyticsRuntime(projectId, origin)
				: undefined,
		store: databaseStore(binding.databaseId),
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
			allowPlusAddresses: binding.allowPlusAddresses,
			blockDisposableEmails: binding.blockDisposableEmails,
			blockedEmailDomains: binding.blockedEmailDomains,
			blockAbusiveIps: binding.blockAbusiveIps,
			allowedSignupEmails: binding.allowedSignupEmails,
			sessionExpiry: binding.sessionExpiry,
			sessionUpdateAge: binding.sessionUpdateAge,
			sessionMaxLifetime: binding.sessionMaxLifetime,
			sessionCookieCacheMaxAge: binding.sessionCookieCacheMaxAge,
			accessTokenTtl: binding.accessTokenExpiry,
			requireEmailVerification: binding.requireEmailVerification,
			verificationLinkSameBrowser: binding.verificationLinkSameBrowser,
			signInRecords: Boolean(binding.signInRecordsSince),
			providers,
			emailTemplates: binding.emailTemplates,
		},
		authBaseUrl: origin ? `${origin}/_ploy/auth` : null,
		appOrigin: origin,
		isAllowedAppOrigin: (candidate: string) =>
			candidate === origin ||
			(cookieDomain !== null &&
				origin !== null &&
				isOriginWithinCookieDomain(candidate, cookieDomain, origin)),
		cookieDomain,
		validatedCookieDomain: trustedCookieDomain,
		clientIp: c.req.header("X-Ploy-Client-Ip") ?? null,
		// Calls from the project's server code carry that server's user agent.
		userAgent:
			c.req.header("X-Ploy-Auth-Transport") === "browser"
				? (c.req.header("User-Agent") ?? null)
				: null,
		secureCookies: origin
			? origin.startsWith("https:")
			: process.env.NODE_ENV === "production",
		rateLimiter: anonymous
			? hashedAuthRateLimiter(binding.jwtSecret)
			: redisAuthRateLimiter,
		rpName: authAppName(binding.displayName, deployment.project.name),
		email: authEmailSender({
			organizationId: deployment.project.organizationId,
			projectId,
			projectName: deployment.project.name,
			emailAccessStatus:
				deployment.project.organization?.emailAccess?.status ?? null,
			platformDomain:
				deployment.project.organization?.emailDomains[0]?.domain ?? null,
			binding: {
				emailFromLocalPart: binding.emailFromLocalPart,
				emailFromName: binding.emailFromName,
				emailDomain: binding.emailDomain ?? null,
			},
		}),
		onSignInAttempt: (attempt) => {
			countSignInAttempt(projectId, attempt);
		},
		onEmailError: logAuthEmailError(projectId),
		onWarning: (message, details) => {
			logger.warn(message, { projectId, ...details });
		},
		blockedEmailDomains: cachedBlockedEmailDomains,
		isDisposableEmailDomain: isDisposableEmailDomainOrMailHost,
		isAbusiveIp,
		humanChallenge: turnstileChallenge(projectId, deploymentId),
		hooks: binding.hooksEnabled
			? deploymentAuthHooks({
					projectId,
					deploymentId,
					host: origin
						? new URL(origin).host
						: deployment.project.deploymentUrl,
				})
			: null,
	};
}

/**
 * Ploy Auth for deployments, mounted at
 * `/runtime/:projectId/:deploymentId/auth`. Reached by the handler's
 * `/_ploy/auth/*` proxy and by the worker's scoped `PLOY_AUTH` binding.
 */
export const authRoutes = createAuthRoutes({ resolveRuntime });
