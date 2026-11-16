import { HTTPException } from "hono/http-exception";

import { resolveAuthAnalyticsRuntime } from "@/services/analytics-identity.js";
import { canUseProductionAuth } from "@/services/auth-access.js";
import { dbService } from "@/services/db.js";

import { consumeRateLimit } from "@meetploy/cache";
import {
	db,
	EmailAccessStatus,
	EmailDomainKind,
	EmailDomainStatus,
	EmailPurpose,
	getAuthBlockedEmailDomains,
} from "@meetploy/db";
import { EmailError, sendEmail } from "@meetploy/email";
import { setDiagnosticOrganization } from "@meetploy/instrumentation";
import { logger } from "@meetploy/logger";
import { AUTH_HOOK_HEADER, AUTH_HOOK_PATH } from "@meetploy/shared";
import {
	canonicalHandlerHost,
	handlerInternalFetch,
	projectCookieDomainError,
} from "@meetploy/tools";
import {
	createAuthHooks,
	createAuthRoutes,
	isHostWithinDomain,
	isOriginWithinCookieDomain,
	PLOY_AUTH_TABLES,
	type AuthEmailSender,
	type AuthHooksRuntime,
	type AuthRuntime,
	type AuthSettings,
	type AuthStore,
	type RateLimiter,
} from "@meetploy/tools/auth";

import type { Context } from "hono";
/** Email requests fail closed; ordinary sign-in remains available during outages. */
export const redisRateLimiter: RateLimiter = {
	hit(key, limit, windowSeconds) {
		return consumeRateLimit(
			key,
			limit,
			windowSeconds,
			1,
			!key.includes(":email"),
		);
	},
};

/** Admin edits reach sign-ups within this long. */
const BLOCKED_EMAIL_DOMAINS_TTL_MS = 60_000;
let blockedEmailDomainsCache: {
	value: Promise<readonly string[]>;
	expiresAt: number;
} | null = null;

/** The platform's blocked registration domains, cached briefly per process. */
export function cachedBlockedEmailDomains(): Promise<readonly string[]> {
	const now = Date.now();
	if (!blockedEmailDomainsCache || blockedEmailDomainsCache.expiresAt <= now) {
		const value = getAuthBlockedEmailDomains();
		blockedEmailDomainsCache = {
			value,
			expiresAt: now + BLOCKED_EMAIL_DOMAINS_TTL_MS,
		};
		// A failed read must not be served for the rest of the window.
		value.catch(() => {
			if (blockedEmailDomainsCache?.value === value) {
				blockedEmailDomainsCache = null;
			}
		});
	}
	return blockedEmailDomainsCache.value;
}

function databaseStore(databaseId: string): AuthStore {
	return {
		query: (sql, params) => dbService.query(databaseId, sql, params),
		execute: (sql, params) => dbService.execute(databaseId, sql, params),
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

export interface AuthEmailSenderInput {
	organizationId: string;
	projectId: string;
	projectName: string;
	emailAccessStatus: EmailAccessStatus | null;
	/** The organization's verified <org>.ploy.email domain, if any. */
	platformDomain: string | null;
	binding: {
		emailFromLocalPart: string;
		emailFromName: string | null;
		emailDomain: {
			organizationId: string;
			domain: string;
			status: EmailDomainStatus;
		} | null;
	};
}

/**
 * Sends a project's auth emails through Ploy Email, from the binding's domain
 * when it is a verified domain of the organization and from the platform
 * domain otherwise. Null while the organization may not send email.
 */
export function authEmailSender(
	input: AuthEmailSenderInput,
): AuthEmailSender | null {
	if (input.emailAccessStatus !== EmailAccessStatus.APPROVED) {
		return null;
	}
	const custom = input.binding.emailDomain;
	const domain =
		custom?.organizationId === input.organizationId &&
		custom.status === EmailDomainStatus.VERIFIED
			? custom.domain
			: input.platformDomain;
	if (!domain) {
		return null;
	}
	const name = (input.binding.emailFromName ?? input.projectName)
		.replace(/[\r\n<>]+/g, " ")
		.trim();
	const address = `${input.binding.emailFromLocalPart}@${domain}`;
	const from = name ? `${name} <${address}>` : address;
	return {
		async send(message) {
			await sendEmail({
				organizationId: input.organizationId,
				projectId: input.projectId,
				purpose: EmailPurpose.AUTH,
				from,
				to: message.to,
				subject: message.subject,
				html: message.html,
				text: message.text,
			});
		},
	};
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

function logEmailError(projectId: string) {
	return (error: unknown, kind: string) => {
		if (error instanceof EmailError) {
			logger.warn("Auth email not sent", { projectId, kind, code: error.code });
			return;
		}
		logger.error("Auth email failed", {
			projectId,
			kind,
			err: error instanceof Error ? error : new Error(String(error)),
		});
	};
}

/**
 * Calls the deployment's `auth` hooks on the handler's trusted internal path,
 * pinned to the deployment that serves this auth request.
 */
export function deploymentAuthHooks(target: {
	projectId: string;
	deploymentId: string;
	host: string;
}): AuthHooksRuntime {
	const host = canonicalHandlerHost(target.host);
	return createAuthHooks({
		call: (name, event, signal) =>
			handlerInternalFetch(host, AUTH_HOOK_PATH, {
				method: "POST",
				headers: {
					[AUTH_HOOK_HEADER]: name,
					"X-Ploy-Host": host,
					"X-Ploy-Project-Id": target.projectId,
					"X-Ploy-Deployment-Id": target.deploymentId,
					"Content-Type": "application/json",
				},
				body: JSON.stringify({ event }),
				signal,
			}),
		onError: (error, attempt) => {
			logger.warn("Auth hook failed", {
				projectId: target.projectId,
				deploymentId: target.deploymentId,
				hook: error.hook,
				attempt,
				error: error.message,
			});
		},
	});
}

async function resolveRuntime(c: Context): Promise<AuthRuntime> {
	const projectId = c.req.param("projectId") ?? "";
	const deploymentId = c.req.param("deploymentId") ?? "";
	const deployment = await db.query.deployment.findFirst({
		where: { id: deploymentId, projectId },
		columns: { id: true, branch: true, sourceVerified: true },
		with: {
			project: {
				columns: { organizationId: true, name: true, deploymentUrl: true },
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
		analytics: c.req.path.includes("/auth/analytics/")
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
			sessionExpiry: binding.sessionExpiry,
			sessionUpdateAge: binding.sessionUpdateAge,
			sessionMaxLifetime: binding.sessionMaxLifetime,
			sessionCookieCacheMaxAge: binding.sessionCookieCacheMaxAge,
			accessTokenTtl: binding.accessTokenExpiry,
			requireEmailVerification: binding.requireEmailVerification,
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
		secureCookies: origin
			? origin.startsWith("https:")
			: process.env.NODE_ENV === "production",
		rateLimiter: redisRateLimiter,
		rpName: deployment.project.name,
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
		onEmailError: logEmailError(projectId),
		onWarning: (message, details) => {
			logger.warn(message, { projectId, ...details });
		},
		blockedEmailDomains: cachedBlockedEmailDomains,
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
