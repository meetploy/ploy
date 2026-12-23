import { randomBytes, randomUUID } from "node:crypto";

import { HTTPException } from "hono/http-exception";

import {
	db,
	repositoryBrokerCustomerConsent as consent,
	repositoryBrokerGrant,
	sql,
} from "@meetploy/db";
import { logger } from "@meetploy/logger";

import { pkceChallenge } from "./native-oauth-policy.js";
import { revokeCustomerGrants } from "./repository-broker-customer-access.js";
import { customerApp } from "./repository-broker-customer-app.js";
import {
	exchangeGitHubCode,
	gitHubAuthorizeUrl,
	gitHubCallbackUrl,
	gitHubUser,
	selectableRepositories,
} from "./repository-broker-customer-github.js";
import {
	DEFAULT_CONSENT_TICKET_SECONDS,
	equalBrokerSecret,
	hashBrokerSecret,
} from "./repository-broker-policy.js";
import {
	findBroker,
	repositorySelection,
	revokeRepositoryLease,
} from "./repository-broker.js";

import type { serviceRepositoryBroker } from "@meetploy/db";

type Broker = typeof serviceRepositoryBroker.$inferSelect;
interface Identity {
	issuer: string;
	subject: string;
}
/** Wrong addresses a link survives; after that it is dead. */
export const MAX_ACCOUNT_ATTEMPTS = 5;

function deny(message = "Repository authorization denied"): never {
	throw new HTTPException(403, { message });
}
function denyUsedUp(app: string): never {
	deny(
		`Too many wrong addresses were entered, so this link no longer works. Nothing was connected. Start again in the ${app} app; a new link works right away.`,
	);
}
function secret(): string {
	return randomBytes(32).toString("base64url");
}
function normalizedEmail(value: string): string {
	return value.trim().toLowerCase();
}

/** The service proves the project with its secret and vouches for its signed-in customer. */
export async function startCustomerConsent(
	b: Broker,
	input: {
		tenantId: string;
		identity: Identity;
		email: string;
		permissions: string[];
		ttlSeconds: number;
		consentTtlSeconds?: number;
	},
) {
	const app = customerApp(b.projectId);
	if (!app) {
		throw new HTTPException(503, {
			message: "Customer repository access is not configured",
		});
	}
	if (
		input.identity.issuer !== app.issuer ||
		(input.permissions.includes("publish") && !b.publishEnabled)
	) {
		deny();
	}
	const ticket = secret();
	const expiresAt = new Date(
		Date.now() +
			(input.consentTtlSeconds ?? DEFAULT_CONSENT_TICKET_SECONDS) * 1000,
	);
	const id = randomUUID();
	await db.insert(consent).values({
		id,
		brokerId: b.id,
		brokerVersion: b.version,
		appId: app.appId,
		tenantId: input.tenantId,
		customerIssuer: input.identity.issuer,
		customerSubject: input.identity.subject,
		accountEmail: normalizedEmail(input.email),
		permissions: [...new Set(["read", ...input.permissions])],
		ticketHash: hashBrokerSecret(ticket),
		grantExpiresAt: new Date(Date.now() + input.ttlSeconds * 1000),
		expiresAt,
	});
	return {
		consentId: id,
		consentUrl: `${b.issuer}/repository-broker/consent/${id}?ticket=${ticket}`,
		expiresAt: expiresAt.getTime(),
	};
}

export async function isCustomerConsent(id: string): Promise<boolean> {
	return !!(await db.query.repositoryBrokerCustomerConsent.findFirst({
		columns: { id: true },
		where: { id },
	}));
}

async function pending(id: string) {
	const c = await db.query.repositoryBrokerCustomerConsent.findFirst({
		where: { id, expiresAt: { gt: new Date() } },
	});
	if (!c || c.grantExpiresAt.getTime() <= Date.now()) {
		deny("This link has expired. Start again in the app.");
	}
	const b = await findBroker(c.brokerId);
	const app = customerApp(b.projectId);
	if (
		!b.enabled ||
		b.version !== c.brokerVersion ||
		app?.appId !== c.appId ||
		app.issuer !== c.customerIssuer ||
		(c.permissions.includes("publish") && !b.publishEnabled)
	) {
		deny("The service connection changed. Start again in the app.");
	}
	return { b, app, c };
}
export async function openCustomerLink(id: string, ticket: string) {
	const result = await pending(id);
	if (!result.c.ticketHash || !equalBrokerSecret(ticket, result.c.ticketHash)) {
		deny("This link was already used or is invalid. Start again in the app.");
	}
	if (result.c.accountAttempts >= MAX_ACCOUNT_ATTEMPTS) {
		denyUsedUp(result.app.name);
	}
	return result;
}

/**
 * Uses up the link for one browser. The person must name the account the link
 * was made for, so a link from someone else's account stops here.
 */
export async function claimCustomerLink(
	id: string,
	ticket: string,
	email: string,
): Promise<{ browser: string; expiresAt: Date }> {
	const { app, c } = await openCustomerLink(id, ticket);
	const unclaimed = sql`${consent.id} = ${id} AND ${consent.ticketHash} = ${c.ticketHash}`;
	const [attempt] = await db
		.update(consent)
		.set({ accountAttempts: sql`${consent.accountAttempts} + 1` })
		.where(
			sql`${unclaimed} AND ${consent.accountAttempts} < ${MAX_ACCOUNT_ATTEMPTS}`,
		)
		.returning();
	if (!attempt) {
		deny("This link was already used or is invalid. Start again in the app.");
	}
	if (!c.accountEmail || normalizedEmail(email) !== c.accountEmail) {
		if (attempt.accountAttempts >= MAX_ACCOUNT_ATTEMPTS) {
			denyUsedUp(app.name);
		}
		deny(
			`This link was made for a different ${app.name} account. Nothing was connected. If you did not start this in the app yourself, close this page.`,
		);
	}
	const browser = secret();
	const [claimed] = await db
		.update(consent)
		.set({ browserHash: hashBrokerSecret(browser), ticketHash: null })
		.where(unclaimed)
		.returning();
	if (!claimed) {
		deny("This link was already used or is invalid. Start again in the app.");
	}
	return { browser, expiresAt: c.expiresAt };
}

export async function claimedConsent(id: string, browser: string) {
	const result = await pending(id);
	if (
		!result.c.browserHash ||
		!equalBrokerSecret(browser, result.c.browserHash)
	) {
		deny("Continue in the browser you started in, or start again in the app.");
	}
	return result;
}

/** GitHub sign-in with one-use state and PKCE, both bound to the claiming browser. */
export async function startGitHubSignIn(
	id: string,
	browser: string,
): Promise<string> {
	const { b, app, c } = await claimedConsent(id, browser);
	const state = secret();
	const codeVerifier = secret();
	await db
		.update(consent)
		.set({ stateHash: hashBrokerSecret(state), codeVerifier })
		.where(sql`${consent.id} = ${c.id}`);
	return gitHubAuthorizeUrl(app, {
		callbackUrl: gitHubCallbackUrl(b.issuer),
		state,
		codeChallenge: pkceChallenge(codeVerifier)!,
	});
}
export async function finishGitHubSignIn(
	id: string,
	browser: string,
	state: string,
	code: string | undefined,
): Promise<void> {
	const { b, app, c } = await claimedConsent(id, browser);
	if (!c.stateHash || !equalBrokerSecret(state, c.stateHash)) {
		deny("This GitHub sign-in does not belong to this browser. Try again.");
	}
	const [used] = await db
		.update(consent)
		.set({ stateHash: null, codeVerifier: null })
		.where(
			sql`${consent.id} = ${c.id} AND ${consent.stateHash} = ${c.stateHash}`,
		)
		.returning();
	if (!used || !c.codeVerifier) {
		deny("This GitHub sign-in was already used. Try again.");
	}
	if (!code) {
		// The user declined on GitHub; the page offers to sign in again.
		return;
	}
	try {
		const githubToken = await exchangeGitHubCode(app, {
			code,
			codeVerifier: c.codeVerifier,
			callbackUrl: gitHubCallbackUrl(b.issuer),
		});
		const user = await gitHubUser(githubToken);
		await db
			.update(consent)
			.set({ githubToken, githubUserId: user.id, githubLogin: user.login })
			.where(sql`${consent.id} = ${c.id}`);
	} catch {
		throw new HTTPException(502, {
			message: "GitHub did not confirm the sign-in. Try again.",
		});
	}
}

export async function customerSelection(id: string, browser: string) {
	const { b, app, c } = await claimedConsent(id, browser);
	if (!c.githubToken || !c.githubUserId || !c.githubLogin) {
		return { b, app, c, github: null };
	}
	try {
		return {
			b,
			app,
			c,
			github: {
				token: c.githubToken,
				userId: c.githubUserId,
				login: c.githubLogin,
				...(await selectableRepositories(
					c.githubToken,
					app,
					c.permissions.includes("publish"),
				)),
			},
		};
	} catch {
		throw new HTTPException(502, {
			message: "GitHub did not return your repositories. Reload to try again.",
		});
	}
}

export async function approveCustomerRepository(
	id: string,
	browser: string,
	repositoryId: number,
) {
	const { b, app, c, github } = await customerSelection(id, browser);
	// Only GitHub's own answer for this user decides; the form names an ID, no more.
	const repo = github?.repositories.find((r) => r.id === repositoryId);
	if (!github || !repo) {
		deny("GitHub does not list this repository for your account and this App.");
	}
	const providerRepositoryId = `github_${repo.id}`;
	const { grant, superseded } = await db.transaction(async (tx) => {
		const [used] = await tx
			.delete(consent)
			.where(
				sql`${consent.id} = ${c.id} AND ${consent.browserHash} = ${c.browserHash}`,
			)
			.returning();
		if (!used) {
			deny("This link was already used. Start again in the app.");
		}
		const current = await tx.query.serviceRepositoryBroker.findFirst({
			where: { id: b.id, version: b.version, enabled: true },
		});
		if (!current) {
			deny("The service connection changed. Start again in the app.");
		}
		const superseded = await tx
			.update(repositoryBrokerGrant)
			.set({
				status: "revoked",
				version: sql`${repositoryBrokerGrant.version} + 1`,
			})
			.where(
				sql`${repositoryBrokerGrant.brokerId} = ${b.id} AND ${repositoryBrokerGrant.customerIssuer} = ${c.customerIssuer} AND ${repositoryBrokerGrant.customerSubject} = ${c.customerSubject} AND ${repositoryBrokerGrant.tenantId} = ${c.tenantId} AND ${repositoryBrokerGrant.providerRepositoryId} = ${providerRepositoryId} AND ${repositoryBrokerGrant.status} = 'active'`,
			)
			.returning();
		const [grant] = await tx
			.insert(repositoryBrokerGrant)
			.values({
				id: c.id,
				brokerId: b.id,
				brokerVersion: b.version,
				customerIssuer: c.customerIssuer,
				customerSubject: c.customerSubject,
				customerGithub: {
					appId: app.appId,
					installationId: repo.installationId,
					userId: github.userId,
					login: github.login,
					repositoryId: repo.id,
					fullName: repo.fullName,
					defaultBranch: repo.defaultBranch,
					private: repo.private,
				},
				clientId: b.nativeClientId,
				tenantId: c.tenantId,
				providerRepositoryId,
				permissions: c.permissions,
				status: "active",
				consentExpiresAt: c.expiresAt,
				expiresAt: c.grantExpiresAt,
			})
			.returning();
		return { grant, superseded };
	});
	for (const prior of superseded) {
		const leases = await db.query.repositoryBrokerLease.findMany({
			where: {
				grantId: prior.id,
				revokedAt: { isNull: true },
				operation: { ne: "bind" },
			},
		});
		await Promise.all(leases.map((l) => revokeRepositoryLease(b.id, l.id)));
	}
	return { app, selection: await repositorySelection(b, grant) };
}

export async function customerConsentStatus(
	b: Broker,
	input: { tenantId: string; identity: Identity; consentId: string },
) {
	const owner = {
		id: input.consentId,
		brokerId: b.id,
		tenantId: input.tenantId,
		customerIssuer: input.identity.issuer,
		customerSubject: input.identity.subject,
	};
	const g = await db.query.repositoryBrokerGrant.findFirst({ where: owner });
	if (g) {
		return g.status === "active" &&
			g.brokerVersion === b.version &&
			g.expiresAt.getTime() > Date.now()
			? {
					status: "active" as const,
					selection: await repositorySelection(b, g),
				}
			: { status: "revoked" as const };
	}
	if (
		!(await db.query.repositoryBrokerCustomerConsent.findFirst({
			columns: { id: true },
			where: owner,
		}))
	) {
		throw new HTTPException(404, { message: "Consent not found" });
	}
	return { status: "pending" as const };
}

/** Customers' GitHub tokens and addresses never outlive the consent. */
export async function cleanupCustomerConsents(): Promise<void> {
	await db
		.update(consent)
		.set({
			ticketHash: null,
			browserHash: null,
			stateHash: null,
			codeVerifier: null,
			githubToken: null,
			accountEmail: null,
		})
		.where(
			sql`${consent.expiresAt} <= ${new Date()} AND ${consent.accountEmail} IS NOT NULL`,
		);
	await db
		.delete(consent)
		.where(sql`${consent.expiresAt} <= ${new Date(Date.now() - 86400000)}`);
}

/** Signed by GitHub. It can only end access, so a replayed delivery is harmless. */
export async function customerAppWebhook(
	projectId: string,
	event: string,
	payload: {
		action?: unknown;
		sender?: { id?: unknown };
		installation?: { id?: unknown };
		repositories_removed?: unknown;
	},
): Promise<void> {
	const app = customerApp(projectId);
	if (!app) {
		return;
	}
	const github = repositoryBrokerGrant.customerGithub;
	const ofApp = sql`${github}->>'appId' = ${app.appId}`;
	const installationId = payload.installation?.id;
	let revoked = 0;
	if (
		event === "github_app_authorization" &&
		payload.action === "revoked" &&
		Number.isSafeInteger(payload.sender?.id)
	) {
		revoked = await revokeCustomerGrants(
			sql`${ofApp} AND ${github}->>'userId' = ${String(payload.sender?.id)}`,
		);
	} else if (
		event === "installation" &&
		payload.action === "deleted" &&
		Number.isSafeInteger(installationId)
	) {
		revoked = await revokeCustomerGrants(
			sql`${ofApp} AND ${github}->>'installationId' = ${String(installationId)}`,
		);
	} else if (
		event === "installation_repositories" &&
		Number.isSafeInteger(installationId) &&
		Array.isArray(payload.repositories_removed)
	) {
		for (const removed of payload.repositories_removed as { id?: unknown }[]) {
			if (Number.isSafeInteger(removed?.id)) {
				revoked += await revokeCustomerGrants(
					sql`${ofApp} AND ${github}->>'installationId' = ${String(installationId)} AND ${github}->>'repositoryId' = ${String(removed.id)}`,
				);
			}
		}
	}
	if (revoked) {
		logger.info("GitHub ended customer repository access", {
			projectId,
			event,
			revoked,
		});
	}
}
