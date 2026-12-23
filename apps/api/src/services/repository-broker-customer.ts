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
import {
	customerGrantApp,
	isCustomerGrant,
	revokeCustomerGrants,
} from "./repository-broker-customer-access.js";
import { customerApp } from "./repository-broker-customer-app.js";
import {
	exchangeGitHubCode,
	gitHubAuthorizeUrl,
	gitHubCallbackUrl,
	gitHubUser,
	revokeGitHubUserToken,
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
/** Time to confirm in the service after approving here. */
export const CONFIRMATION_SECONDS = 600;
/** The longest life of a GitHub user token (exchangeGitHubCode refuses more). */
const GITHUB_USER_TOKEN_MS = 28800 * 1000;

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
		/** Must be the configured page: proves the service has the confirmation step. */
		confirmUrl: string;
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
		input.confirmUrl !== app.confirmUrl ||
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
	let unused: string | null = null;
	try {
		const githubToken = await exchangeGitHubCode(app, {
			code,
			codeVerifier: c.codeVerifier,
			callbackUrl: gitHubCallbackUrl(b.issuer),
		});
		unused = githubToken;
		const user = await gitHubUser(githubToken);
		const [stored] = await db
			.update(consent)
			.set({ githubToken, githubUserId: user.id, githubLogin: user.login })
			.where(
				sql`${consent.id} = ${c.id} AND ${consent.browserHash} = ${c.browserHash}`,
			)
			.returning();
		if (stored) {
			unused = c.githubToken;
		}
	} catch {
		throw new HTTPException(502, {
			message: "GitHub did not confirm the sign-in. Try again.",
		});
	} finally {
		if (unused) {
			await revokeGitHubUserToken(app, unused);
		}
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

/**
 * Records what the browser approved, without giving anybody access, and returns
 * the service's page where the customer's own account has to confirm it.
 */
export async function approveCustomerRepository(
	id: string,
	browser: string,
	repositoryId: number,
): Promise<string> {
	const { b, app, c, github } = await customerSelection(id, browser);
	// Only GitHub's own answer for this user decides; the form names an ID, no more.
	const repo = github?.repositories.find((r) => r.id === repositoryId);
	if (!github || !repo) {
		deny("GitHub does not list this repository for your account and this App.");
	}
	const code = secret();
	await db.transaction(async (tx) => {
		// Nobody needs the GitHub user token from here on; cleanup ends it.
		const [used] = await tx
			.update(consent)
			.set({ browserHash: null, stateHash: null, codeVerifier: null })
			.where(
				sql`${consent.id} = ${c.id} AND ${consent.browserHash} = ${c.browserHash}`,
			)
			.returning();
		if (!used) {
			deny("This link was already used. Start again in the app.");
		}
		await tx.insert(repositoryBrokerGrant).values({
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
			providerRepositoryId: `github_${repo.id}`,
			permissions: c.permissions,
			status: "pending",
			consentHash: hashBrokerSecret(code),
			consentExpiresAt: new Date(
				Math.min(
					c.expiresAt.getTime(),
					Date.now() + CONFIRMATION_SECONDS * 1000,
				),
			),
			expiresAt: c.grantExpiresAt,
		});
	});
	return `${app.confirmUrl}?code=${c.id}.${code}`;
}

/** The unconfirmed grant a code belongs to. The code names it and proves the approval. */
async function awaitingConfirmation(b: Broker, code: string) {
	const [id, value] = code.split(".");
	const g = await db.query.repositoryBrokerGrant.findFirst({
		where: { id, brokerId: b.id, status: "pending" },
	});
	if (
		!g ||
		!isCustomerGrant(g) ||
		!g.consentHash ||
		!equalBrokerSecret(value, g.consentHash) ||
		g.consentExpiresAt.getTime() <= Date.now() ||
		g.expiresAt.getTime() <= Date.now() ||
		g.brokerVersion !== b.version ||
		!customerGrantApp(b, g) ||
		(g.permissions.includes("publish") && !b.publishEnabled)
	) {
		deny("This connection was already confirmed, has expired or is invalid.");
	}
	return g;
}

/** What the service's page has to name before the customer confirms. Uses nothing up. */
export async function describeCustomerConfirmation(b: Broker, code: string) {
	const g = await awaitingConfirmation(b, code);
	const c = await db.query.repositoryBrokerCustomerConsent.findFirst({
		columns: { accountEmail: true },
		where: { id: g.id },
	});
	if (!c?.accountEmail) {
		deny("This connection was already confirmed, has expired or is invalid.");
	}
	return {
		account: {
			issuer: g.customerIssuer,
			subject: g.customerSubject,
			email: c.accountEmail,
		},
		repository: g.customerGithub.fullName,
		permissions: g.permissions,
		expiresAt: g.consentExpiresAt.getTime(),
	};
}

/**
 * Gives the grant its effect. The service vouches that `identity` is signed in
 * in the browser that brought the code; it must be the customer who started.
 */
export async function confirmCustomerGrant(
	b: Broker,
	input: { identity: Identity; code: string },
) {
	const g = await awaitingConfirmation(b, input.code);
	if (
		input.identity.issuer !== g.customerIssuer ||
		input.identity.subject !== g.customerSubject
	) {
		deny("Another account started this connection.");
	}
	const { grant, superseded } = await db.transaction(async (tx) => {
		const [confirmed] = await tx
			.update(repositoryBrokerGrant)
			.set({ consentHash: null })
			.where(
				sql`${repositoryBrokerGrant.id} = ${g.id} AND ${repositoryBrokerGrant.status} = 'pending' AND ${repositoryBrokerGrant.consentHash} = ${g.consentHash}`,
			)
			.returning();
		if (!confirmed) {
			deny("This connection was already confirmed, has expired or is invalid.");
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
				sql`${repositoryBrokerGrant.brokerId} = ${b.id} AND ${repositoryBrokerGrant.customerIssuer} = ${g.customerIssuer} AND ${repositoryBrokerGrant.customerSubject} = ${g.customerSubject} AND ${repositoryBrokerGrant.tenantId} = ${g.tenantId} AND ${repositoryBrokerGrant.providerRepositoryId} = ${g.providerRepositoryId} AND ${repositoryBrokerGrant.status} = 'active'`,
			)
			.returning();
		const [grant] = await tx
			.update(repositoryBrokerGrant)
			.set({ status: "active" })
			.where(sql`${repositoryBrokerGrant.id} = ${g.id}`)
			.returning();
		await tx
			.update(consent)
			.set({ accountEmail: null, expiresAt: new Date() })
			.where(sql`${consent.id} = ${g.id}`);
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
	return {
		status: "active" as const,
		selection: await repositorySelection(b, grant),
	};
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
		if (
			g.status === "pending" &&
			g.brokerVersion === b.version &&
			g.consentExpiresAt.getTime() > Date.now()
		) {
			return { status: "pending" as const };
		}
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

/** GitHub user tokens that no step can use any more: approved or expired consents. */
async function endGitHubUserTokens(): Promise<void> {
	const now = Date.now();
	const consents = await db.query.repositoryBrokerCustomerConsent.findMany({
		// Tokens are read one by one: one that cannot be decrypted must not keep
		// the others alive.
		columns: { id: true, brokerId: true, appId: true, expiresAt: true },
		where: {
			githubToken: { isNotNull: true },
			OR: [
				{ browserHash: { isNull: true } },
				{ expiresAt: { lte: new Date(now) } },
			],
		},
		limit: 100,
	});
	let pending = 0;
	await Promise.all(
		consents.map(async (c) => {
			const b = await db.query.serviceRepositoryBroker.findFirst({
				where: { id: c.brokerId },
			});
			const app = b && customerApp(b.projectId);
			const ended =
				app?.appId !== c.appId ||
				c.expiresAt.getTime() + GITHUB_USER_TOKEN_MS <= now ||
				(await db.query.repositoryBrokerCustomerConsent
					.findFirst({ columns: { githubToken: true }, where: { id: c.id } })
					.then(
						async (row) =>
							!row?.githubToken ||
							(await revokeGitHubUserToken(app, row.githubToken)),
					)
					.catch(() => false));
			if (ended) {
				await db
					.update(consent)
					.set({ githubToken: null })
					.where(sql`${consent.id} = ${c.id}`);
			} else {
				pending++;
			}
		}),
	);
	if (pending) {
		logger.warn("GitHub did not confirm the end of user tokens; trying again", {
			pending,
		});
	}
}

/** Unconfirmed grants, customers' GitHub tokens and addresses never outlive the consent. */
export async function cleanupCustomerConsents(): Promise<void> {
	// Text, because a Date in raw SQL is sent in the process's own time zone.
	const now = new Date().toISOString();
	const yesterday = new Date(Date.now() - 86400000).toISOString();
	await revokeCustomerGrants(
		sql`${repositoryBrokerGrant.status} = 'pending' AND ${repositoryBrokerGrant.consentExpiresAt} <= ${now}`,
	);
	await db
		.update(consent)
		.set({
			ticketHash: null,
			browserHash: null,
			stateHash: null,
			codeVerifier: null,
			accountEmail: null,
		})
		.where(
			sql`${consent.expiresAt} <= ${now} AND ${consent.accountEmail} IS NOT NULL`,
		);
	await db.delete(consent).where(sql`${consent.expiresAt} <= ${yesterday}`);
	await endGitHubUserTokens();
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
