import { createRoute, OpenAPIHono } from "@hono/zod-openapi";
import { bodyLimit } from "hono/body-limit";
import { html } from "hono/html";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import { assertOrganizationManager } from "@/middleware/organization-role.js";
import {
	customerAppsConfigured,
	customerAppStatus,
} from "@/services/repository-broker-customer-app.js";
import {
	confirmCustomerGrant,
	customerConsentStatus,
	describeCustomerConfirmation,
	isCustomerConsent,
	startCustomerConsent,
} from "@/services/repository-broker-customer.js";
import {
	bindingInput,
	brokerId,
	consentTicketSeconds,
	leaseInput,
	refsInput,
	repositoryIdentity,
	repositoryPermissions,
} from "@/services/repository-broker-policy.js";
import { listRepositoryRefs } from "@/services/repository-broker-refs.js";
import {
	approveRepositoryConsent,
	authenticateBroker,
	authorizeRepository,
	brokerIssuer,
	brokerMetadata,
	configureBroker,
	createBrokerPullRequest,
	eligibleRepositories,
	findBroker,
	issueRepositoryLease,
	listRepositoryGrants,
	pendingConsent,
	revokeRepositoryGrant,
	revokeRepositoryLease,
	startRepositoryConsent,
	revokeRepositoryCommand,
} from "@/services/repository-broker.js";
import { repositoryCommandStatus } from "@/services/repository-broker.js";

import { db } from "@meetploy/db";

import {
	registerCustomerAppRoutes,
	showCustomerConsent,
	submitCustomerConsent,
} from "./repository-broker-customer.js";

import type { ServerTypes } from "@/vars.js";
import type { Context } from "hono";

export interface RepositoryBrokerAuth {
	nativeUserinfo: (
		token: string,
		clientId: string,
	) => Promise<{ sub: string; aud: string; client_id: string } | null>;
	browserUser: (request: Request) => Promise<{ id: string } | null>;
	registration: (clientId: string) => Promise<{
		organizationId: string;
		revision: number;
		deletedAt: Date | null;
	} | null>;
}
const error = {
	description: "Request rejected",
	content: {
		"application/json": { schema: z.object({ message: z.string() }) },
	},
};
const errors = {
	400: error,
	401: error,
	403: error,
	404: error,
	409: error,
	413: error,
	502: error,
	503: error,
};
const jsonBody = <T extends z.ZodType>(schema: T) => ({
	required: true as const,
	content: { "application/json": { schema } },
});
const selectionResponse = z.object({
	repository: z.object({
		id: brokerId,
		url: z.string().url(),
		label: z.string(),
		permissions: repositoryPermissions,
		visibility: z.enum(["public", "private"]),
	}),
	binding: bindingInput.extend({ url: z.string().url() }),
});
const revocationResponse = z.object({
	revoked: z.boolean(),
	pending: z.boolean(),
	uncertain: z.boolean().optional(),
	safeAfter: z.number().optional(),
});
const ok = {
	description: "Repository broker result (no-store)",
	content: {
		"application/json": {
			schema: z.union([
				selectionResponse,
				selectionResponse.array(),
				z.object({
					id: brokerId,
					organizationId: brokerId,
					projectId: brokerId,
					nativeClientId: brokerId,
					issuer: z.string().url(),
					version: z.number(),
					enabled: z.boolean(),
					publishEnabled: z.boolean(),
				}),
				z.object({
					consentId: brokerId,
					consentUrl: z.string().url(),
					expiresAt: z.number(),
				}),
				z.object({
					status: z.string(),
					selection: selectionResponse.optional(),
				}),
				z.object({ available: z.boolean() }),
				z.object({
					account: z.object({
						issuer: z.string().url(),
						subject: brokerId,
						email: z.string(),
					}),
					repository: z.string(),
					permissions: z.string().array(),
					expiresAt: z.number(),
				}),
				leaseInput.safeExtend({
					url: z.string().url(),
					grantId: brokerId,
					token: z.string(),
					leaseExpiresAt: z.number(),
					credentialExpiresAt: z.number(),
				}),
				revocationResponse,
				z.object({
					grantId: brokerId,
					status: z.string(),
					publicationStatus: z.string().nullable(),
					publicationResult: z
						.object({
							number: z.number(),
							url: z.string(),
							headSha: z.string(),
							base: z.string(),
						})
						.nullable(),
					leaseExpiresAt: z.number(),
					credentialExpiresAt: z.number().nullable(),
					credentialExpiryObserved: z.boolean(),
				}),
				z.object({
					pullRequest: z.object({ number: z.number(), url: z.string().url() }),
					revocation: revocationResponse,
				}),
				z.object({
					repositoryId: brokerId,
					kind: z.enum(["branches", "pulls", "commit"]),
					page: z.number(),
					nextPage: z.number().nullable(),
					defaultBranch: z.string().nullable(),
					refs: z
						.array(z.object({ name: z.string(), sha: z.string() }))
						.optional(),
					pulls: z
						.array(
							z.object({
								number: z.number(),
								title: z.string(),
								headRef: z.string(),
								headSha: z.string(),
								baseRef: z.string(),
								draft: z.boolean(),
								crossRepository: z.boolean(),
							}),
						)
						.optional(),
					commit: z.object({ sha: z.string() }).nullable().optional(),
				}),
			]),
		},
	},
};
function bearer(c: Context) {
	const value = c.req.header("authorization");
	if (!value?.startsWith("Bearer ") || value.length > 8192) {
		throw new HTTPException(401, { message: "Bearer token required" });
	}
	return value.slice(7);
}
function brokerIdParam(c: Context) {
	const brokerId = c.req.param("brokerId");
	if (!brokerId) {
		throw new HTTPException(404, { message: "Repository broker not found" });
	}
	return brokerId;
}
const consentTicket = z.string().min(40).max(100);
const consentForm = z
	.object({
		ticket: consentTicket,
		repositoryId: brokerId,
		confirmation: z.literal("ALLOW"),
	})
	.strict();
function parseConsentInput<T extends z.ZodType>(
	schema: T,
	input: unknown,
	message: string,
): z.infer<T> {
	const parsed = schema.safeParse(input);
	if (!parsed.success) {
		throw new HTTPException(400, { message });
	}
	return parsed.data;
}
export function createRepositoryBrokerRoutes(auth: RepositoryBrokerAuth) {
	const publicRoutes = new OpenAPIHono<ServerTypes>();
	const managementRoutes = new OpenAPIHono<ServerTypes>();
	for (const routes of [publicRoutes, managementRoutes]) {
		routes.use(
			"/*",
			async (c, next) =>
				// GitHub lists every repository of an installation in its webhooks.
				await bodyLimit({
					maxSize: /\/customer\/webhook\/[^/]+$/.test(c.req.path)
						? 25 * 1024 * 1024
						: 96 * 1024,
				})(c, next),
		);
		routes.use("/*", async (c, next) => {
			c.header("Cache-Control", "no-store");
			c.header("Pragma", "no-cache");
			c.header("Referrer-Policy", "no-referrer");
			c.header("X-Content-Type-Options", "nosniff");
			await next();
		});
	}
	const liveRegistration = async (
		b: Awaited<ReturnType<typeof findBroker>>,
	) => {
		const r = await auth.registration(b.nativeClientId);
		if (
			!r ||
			r.deletedAt ||
			r.organizationId !== b.organizationId ||
			r.revision !== b.nativeClientRevision ||
			b.issuer !== brokerIssuer()
		) {
			throw new HTTPException(403, {
				message: "Native client connection changed; configure the broker again",
			});
		}
	};
	const native = async (c: Context) => {
		if (
			process.env.REPOSITORY_BROKER_ENABLED !== "true" &&
			!c.req.path.endsWith("/revoke")
		) {
			throw new HTTPException(503, {
				message: "Repository broker is not enabled on this Ploy instance",
			});
		}
		const b = await findBroker(brokerIdParam(c));
		await liveRegistration(b);
		const principal = await auth.nativeUserinfo(bearer(c), b.nativeClientId);
		if (
			(!b.enabled && !c.req.path.endsWith("/revoke")) ||
			!principal ||
			principal.aud !== b.nativeClientId ||
			principal.client_id !== b.nativeClientId
		) {
			throw new HTTPException(401, {
				message: "Approved native client login required",
			});
		}
		return { b, ownerUserId: principal.sub };
	};
	const service = async (c: Context) => {
		const b = await authenticateBroker(brokerIdParam(c), bearer(c));
		const cleanup =
			c.req.method === "DELETE" ||
			c.req.path.endsWith("/commands/status") ||
			/\/leases\/revoke-(command|task)$/.test(c.req.path);
		if (!cleanup) {
			if (!b.enabled || process.env.REPOSITORY_BROKER_ENABLED !== "true") {
				throw new HTTPException(503, {
					message: "Repository broker is not enabled",
				});
			}
			await liveRegistration(b);
		}
		return b;
	};
	const params = z.object({ brokerId });
	const listInput = z
		.object({ tenantId: brokerId, identity: repositoryIdentity })
		.strict();
	publicRoutes.openapi(
		createRoute({
			method: "post",
			path: "/{brokerId}/consents",
			request: {
				params,
				body: jsonBody(
					z
						.object({
							tenantId: brokerId,
							permissions: repositoryPermissions,
							ttlSeconds: z.number().int().min(60).max(2592000),
							consentTtlSeconds: consentTicketSeconds.optional(),
						})
						.strict(),
				),
			},
			responses: { 200: ok, ...errors },
		}),
		async (c) => {
			const { b, ownerUserId } = await native(c);
			return c.json(
				await startRepositoryConsent(b, ownerUserId, c.req.valid("json")),
				200,
			);
		},
	);
	publicRoutes.openapi(
		createRoute({
			method: "get",
			path: "/{brokerId}/repositories",
			request: { params, query: z.object({ tenantId: brokerId }) },
			responses: { 200: ok, ...errors },
		}),
		async (c) => {
			const { b, ownerUserId } = await native(c);
			return c.json(
				await listRepositoryGrants(b, c.req.valid("query").tenantId, {
					issuer: b.issuer,
					subject: ownerUserId,
				}),
				200,
			);
		},
	);
	publicRoutes.openapi(
		createRoute({
			method: "get",
			path: "/{brokerId}/consents/{consentId}",
			request: { params: params.extend({ consentId: brokerId }) },
			responses: { 200: ok, ...errors },
		}),
		async (c) => {
			const { b, ownerUserId } = await native(c);
			const g = await db.query.repositoryBrokerGrant.findFirst({
				where: {
					id: c.req.valid("param").consentId,
					brokerId: b.id,
					ownerUserId,
				},
			});
			if (!g) {
				throw new HTTPException(404, { message: "Consent not found" });
			}
			if (g.status !== "active") {
				return c.json({ status: g.status }, 200);
			}
			const { selection } = await authorizeRepository(b, {
				tenantId: g.tenantId,
				repositoryId: g.providerRepositoryId!,
				authorizationId: g.id,
				version: g.version,
				identity: { issuer: b.issuer, subject: ownerUserId },
			});
			return c.json({ status: "active", selection }, 200);
		},
	);
	publicRoutes.openapi(
		createRoute({
			method: "post",
			path: "/{brokerId}/grants/list",
			request: { params, body: jsonBody(listInput) },
			responses: { 200: ok, ...errors },
		}),
		async (c) => {
			const b = await service(c);
			const i = c.req.valid("json");
			return c.json(await listRepositoryGrants(b, i.tenantId, i.identity), 200);
		},
	);
	publicRoutes.openapi(
		createRoute({
			method: "post",
			path: "/{brokerId}/grants/authorize",
			request: { params, body: jsonBody(bindingInput) },
			responses: { 200: ok, ...errors },
		}),
		async (c) =>
			c.json(
				(await authorizeRepository(await service(c), c.req.valid("json")))
					.selection,
				200,
			),
	);
	publicRoutes.openapi(
		createRoute({
			method: "post",
			path: "/{brokerId}/grants/refs",
			request: { params, body: jsonBody(refsInput) },
			responses: { 200: ok, ...errors },
		}),
		async (c) =>
			c.json(
				await listRepositoryRefs(await service(c), c.req.valid("json")),
				200,
			),
	);
	publicRoutes.openapi(
		createRoute({
			method: "post",
			path: "/{brokerId}/leases",
			request: { params, body: jsonBody(leaseInput) },
			responses: { 200: ok, ...errors },
		}),
		async (c) =>
			c.json(
				await issueRepositoryLease(await service(c), c.req.valid("json")),
				200,
			),
	);
	publicRoutes.openapi(
		createRoute({
			method: "delete",
			path: "/{brokerId}/leases/{grantId}",
			request: { params: params.extend({ grantId: brokerId }) },
			responses: { 200: ok, ...errors },
		}),
		async (c) => {
			const b = await service(c);
			return c.json(
				await revokeRepositoryLease(b.id, c.req.valid("param").grantId),
				200,
			);
		},
	);
	const recoveryInput = z
		.object({
			tenantId: brokerId,
			identity: repositoryIdentity,
			taskId: z.string().uuid(),
		})
		.strict();
	publicRoutes.openapi(
		createRoute({
			method: "post",
			path: "/{brokerId}/commands/status",
			request: {
				params,
				body: jsonBody(recoveryInput.extend({ commandId: z.string().uuid() })),
			},
			responses: { 200: ok, ...errors },
		}),
		async (c) =>
			c.json(
				await repositoryCommandStatus(await service(c), c.req.valid("json")),
				200,
			),
	);
	publicRoutes.openapi(
		createRoute({
			method: "post",
			path: "/{brokerId}/leases/revoke-command",
			request: {
				params,
				body: jsonBody(recoveryInput.extend({ commandId: z.string().uuid() })),
			},
			responses: { 200: ok, ...errors },
		}),
		async (c) =>
			c.json(
				await revokeRepositoryCommand(await service(c), c.req.valid("json")),
				200,
			),
	);
	publicRoutes.openapi(
		createRoute({
			method: "post",
			path: "/{brokerId}/leases/revoke-task",
			request: { params, body: jsonBody(recoveryInput) },
			responses: { 200: ok, ...errors },
		}),
		async (c) =>
			c.json(
				await revokeRepositoryCommand(await service(c), c.req.valid("json")),
				200,
			),
	);
	publicRoutes.openapi(
		createRoute({
			method: "post",
			path: "/{brokerId}/pull-requests",
			request: { params, body: jsonBody(leaseInput) },
			responses: { 200: ok, ...errors },
		}),
		async (c) =>
			c.json(
				await createBrokerPullRequest(await service(c), c.req.valid("json")),
				200,
			),
	);
	publicRoutes.openapi(
		createRoute({
			method: "post",
			path: "/{brokerId}/grants/{grantId}/revoke",
			request: {
				params: params.extend({ grantId: brokerId }),
				body: jsonBody(
					z.object({ confirmation: z.literal("REVOKE") }).strict(),
				),
			},
			responses: { 200: ok, ...errors },
		}),
		async (c) => {
			const { b, ownerUserId } = await native(c);
			return c.json(
				await revokeRepositoryGrant(
					b,
					c.req.valid("param").grantId,
					ownerUserId,
				),
				200,
			);
		},
	);
	publicRoutes.openapi(
		createRoute({
			method: "post",
			path: "/{brokerId}/customer-access",
			request: {
				params,
				body: jsonBody(
					z
						.object({
							issuer: z.string().url(),
							// Missing from a service without the confirmation step.
							confirmUrl: z.string().url().optional(),
						})
						.strict(),
				),
			},
			responses: { 200: ok, ...errors },
		}),
		async (c) => {
			const b = await service(c);
			const app = customerAppStatus(b.projectId);
			const { issuer, confirmUrl } = c.req.valid("json");
			return c.json(
				{
					available:
						!!app && app.issuer === issuer && app.confirmUrl === confirmUrl,
				},
				200,
			);
		},
	);
	publicRoutes.openapi(
		createRoute({
			method: "post",
			path: "/{brokerId}/customer-consents",
			request: {
				params,
				body: jsonBody(
					listInput
						.extend({
							account: z
								.object({
									email: z.string().email().max(320),
									// An unverified address could be a stranger's.
									emailVerified: z.literal(true),
								})
								.strict(),
							// Only compared with the configured page, never a redirect target.
							confirmUrl: z.string().url(),
							permissions: repositoryPermissions,
							ttlSeconds: z.number().int().min(60).max(2592000),
							consentTtlSeconds: consentTicketSeconds.optional(),
						})
						.strict(),
				),
			},
			responses: { 200: ok, ...errors },
		}),
		async (c) => {
			const b = await service(c);
			const { account, ...input } = c.req.valid("json");
			return c.json(
				await startCustomerConsent(b, { ...input, email: account.email }),
				200,
			);
		},
	);
	publicRoutes.openapi(
		createRoute({
			method: "post",
			path: "/{brokerId}/customer-consents/status",
			request: {
				params,
				body: jsonBody(listInput.extend({ consentId: brokerId }).strict()),
			},
			responses: { 200: ok, ...errors },
		}),
		async (c) =>
			c.json(
				await customerConsentStatus(await service(c), c.req.valid("json")),
				200,
			),
	);
	const confirmationCode = z
		.string()
		.regex(/^[0-9a-f-]{36}\.[A-Za-z0-9_-]{43}$/);
	publicRoutes.openapi(
		createRoute({
			method: "post",
			path: "/{brokerId}/customer-consents/confirmation",
			request: {
				params,
				body: jsonBody(z.object({ code: confirmationCode }).strict()),
			},
			responses: { 200: ok, ...errors },
		}),
		async (c) =>
			c.json(
				await describeCustomerConfirmation(
					await service(c),
					c.req.valid("json").code,
				),
				200,
			),
	);
	publicRoutes.openapi(
		createRoute({
			method: "post",
			path: "/{brokerId}/customer-consents/confirm",
			request: {
				params,
				body: jsonBody(
					z
						.object({ identity: repositoryIdentity, code: confirmationCode })
						.strict(),
				),
			},
			responses: { 200: ok, ...errors },
		}),
		async (c) =>
			c.json(
				await confirmCustomerGrant(await service(c), c.req.valid("json")),
				200,
			),
	);
	registerCustomerAppRoutes(publicRoutes);
	publicRoutes.get("/consent/:consentId", async (c) => {
		if (
			customerAppsConfigured() &&
			(await isCustomerConsent(c.req.param("consentId")))
		) {
			return await showCustomerConsent(c, c.req.param("consentId"));
		}
		const user = await auth.browserUser(c.req.raw);
		if (!user) {
			return await c.html(
				html`<!doctype html><title>Sign in to Ploy</title>
					<h1>Sign in to Ploy</h1>
					<p>
						Sign in to your Ploy account, then reopen this consent link.
						Repository access has not been granted.
					</p>
					<a
						href="${new URL(process.env.UI_URL || "http://localhost:3002")
							.origin}"
						>Open Ploy</a
					>`,
				401,
			);
		}
		const ticket = parseConsentInput(
			consentTicket,
			c.req.query("ticket"),
			"Consent link is missing or has an invalid ticket; request a new consent link",
		);
		const { b, g } = await pendingConsent(
			c.req.param("consentId"),
			ticket,
			user.id,
		);
		await liveRegistration(b);
		const repos = await eligibleRepositories(user.id);
		// GitHub shows "Configure" for accounts that already have the app, so the
		// same link installs it or adds repositories to an existing installation.
		// Ploy imports the selected repositories from the installation webhook.
		const installUrl = `https://github.com/apps/${encodeURIComponent(
			process.env.GITHUB_APP_NAME || "ploy-test",
		)}/installations/new`;
		// The link also stops working once the requested grant itself has expired.
		const validUntil = new Date(
			Math.min(g.consentExpiresAt.getTime(), g.expiresAt.getTime()),
		);
		const missingRepository = html`<p>
				Only GitHub repositories that Ploy imported through a Ploy GitHub App
				installation you set up are listed. The app itself asks for more
				permissions on GitHub than this service gets. This service only gets the
				access listed above, and on GitHub you can choose "Only select
				repositories".
			</p>
			<p>
				<a href="${installUrl}" target="_blank" rel="noopener noreferrer"
					>Install the Ploy GitHub App or add repositories to it</a
				>
				on GitHub, signed in with the GitHub account connected to Ploy, then
				<a href="?ticket=${encodeURIComponent(ticket)}">reload this page</a>.
				This consent link stays valid until ${validUntil.toISOString()}.
			</p>`;
		c.header(
			"Content-Security-Policy",
			"default-src 'none'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
		);
		return await c.html(
			html`<!doctype html>
				<html lang="en">
					<meta charset="utf-8" /><meta
						name="viewport"
						content="width=device-width"
					/><title>Allow repository access</title>
					<h1>Allow repository access</h1>
					<p>
						Service project: ${b.projectId}. Native app: ${b.nativeClientId}.
						Tenant context: ${g.tenantId}.
					</p>
					<p>
						Only the selected repository will be shared with this service.
						Approval replaces earlier grants for this repository and tenant;
						existing task connections cannot silently adopt the new grant.
						Permissions: ${g.permissions.join(", ")}. Consent expires
						${g.expiresAt.toISOString()}.
					</p>
					<p>
						Publishing allows repository-wide writes through the trusted
						service. GitHub tokens cannot be restricted to one branch and
						normally expire after about one hour. The service must revoke each
						token after use; a two-minute admission lease does not shorten that
						token lifetime.
					</p>
					${repos.length === 0
						? html`<h2>No repository available yet</h2>
								${missingRepository}`
						: html`<form method="post">
									<input type="hidden" name="ticket" value="${ticket}" /><label
										>Repository
										<select name="repositoryId" required>
											${repos.map(
												(r) =>
													html`<option value="${r.id}">
														${r.fullName}${r.private ? " (private)" : ""}
													</option>`,
											)}
										</select></label
									>
									<p>
										<label
											><input
												type="checkbox"
												name="confirmation"
												value="ALLOW"
												required
											/>I explicitly allow the listed
											read${g.permissions.includes("publish")
												? " and publishing"
												: ""}
											access for this repository.</label
										>
									</p>
									<button type="submit">Allow selected repository</button>
								</form>
								<h2>Repository not listed?</h2>
								${missingRepository}`}
					<p>
						Close this page to decline. No grants are created automatically.
					</p>
				</html>`,
		);
	});
	publicRoutes.post("/consent/:consentId", async (c) => {
		if (
			customerAppsConfigured() &&
			(await isCustomerConsent(c.req.param("consentId")))
		) {
			return await submitCustomerConsent(c, c.req.param("consentId"));
		}
		if (c.req.header("origin") !== brokerIssuer()) {
			throw new HTTPException(403, { message: "Same-origin consent required" });
		}
		const user = await auth.browserUser(c.req.raw);
		if (!user) {
			throw new HTTPException(401, { message: "Ploy browser login required" });
		}
		const form = parseConsentInput(
			consentForm,
			await c.req.parseBody(),
			"Invalid consent form; reopen the consent link and try again",
		);
		const { b } = await pendingConsent(
			c.req.param("consentId"),
			form.ticket,
			user.id,
		);
		await liveRegistration(b);
		await approveRepositoryConsent(
			c.req.param("consentId"),
			form.ticket,
			user.id,
			form.repositoryId,
		);
		return await c.html(
			html`<!doctype html><title>Repository approved</title>
				<h1>Repository approved</h1>
				<p>Return to your app. You may close this page.</p>`,
		);
	});
	const managementParams = z.object({ orgId: brokerId, projectId: brokerId });
	const managementBase = "/{orgId}/projects/{projectId}/repository-broker";
	managementRoutes.openapi(
		createRoute({
			method: "put",
			path: managementBase,
			request: {
				params: managementParams,
				body: jsonBody(
					z
						.object({
							nativeClientId: brokerId,
							serviceSecret: z.string().min(43).max(256),
							enabled: z.boolean(),
							publishEnabled: z.boolean(),
							confirmation: z.literal("CONFIGURE"),
						})
						.strict(),
				),
			},
			responses: { 200: ok, ...errors },
		}),
		async (c) => {
			const user = c.get("user");
			if (!user) {
				throw new HTTPException(401, {
					message: "Ploy platform login required",
				});
			}
			const p = c.req.valid("param");
			const i = c.req.valid("json");
			const r = await auth.registration(i.nativeClientId);
			if (!r || r.deletedAt || r.organizationId !== p.orgId) {
				throw new HTTPException(403, {
					message:
						"Native client must belong to the service project organization",
				});
			}
			return c.json(
				await configureBroker(user.id, p.orgId, p.projectId, {
					...i,
					nativeClientRevision: r.revision,
				}),
				200,
			);
		},
	);
	managementRoutes.openapi(
		createRoute({
			method: "get",
			path: managementBase,
			request: { params: managementParams },
			responses: { 200: ok, ...errors },
		}),
		async (c) => {
			const user = c.get("user");
			if (!user) {
				throw new HTTPException(401, {
					message: "Ploy platform login required",
				});
			}
			const p = c.req.valid("param");
			await assertOrganizationManager(user.id, p.orgId);
			const b = await db.query.serviceRepositoryBroker.findFirst({
				where: { projectId: p.projectId, organizationId: p.orgId },
			});
			if (!b) {
				throw new HTTPException(404, {
					message: "Repository broker not configured",
				});
			}
			return c.json(brokerMetadata(b), 200);
		},
	);
	return { publicRoutes, managementRoutes };
}

export function createRepositoryBrokerPublicGateway(
	publicRoutes: OpenAPIHono<ServerTypes>,
) {
	return new OpenAPIHono<ServerTypes>().route(
		"/repository-broker",
		publicRoutes,
	);
}
