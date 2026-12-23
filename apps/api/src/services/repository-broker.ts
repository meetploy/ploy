import { randomBytes, randomUUID } from "node:crypto";

import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import { assertOrganizationManager } from "@/middleware/organization-role.js";

import {
	sql,
	serviceRepositoryBroker,
	repositoryBrokerGrant,
	repositoryBrokerLease,
	ProjectStatus,
	RepositoryProvider,
	RepositoryStatus,
} from "@meetploy/db";
import {
	issueSelectedRepositoryCredential,
	revokeSelectedRepositoryCredential,
} from "@meetploy/source";

import {
	customerGrantApp,
	customerOwner,
	endCustomerGrant,
	isCustomerGrant,
	isCustomerIssuer,
	recheckCustomerAccess,
} from "./repository-broker-customer-access.js";
import { customerApp } from "./repository-broker-customer-app.js";
import {
	db,
	withRepositoryBrokerConnection,
} from "./repository-broker-fence.js";
import {
	assertLeasePermission,
	assertRepositoryGrant,
	canonicalGitHubUrl,
	commandHash,
	DEFAULT_CONSENT_TICKET_SECONDS,
	equalBrokerSecret,
	hashBrokerSecret,
	taskBindingKey,
	taskScopeHash,
} from "./repository-broker-policy.js";

import type { LeaseInput } from "./repository-broker-policy.js";

type Broker = typeof serviceRepositoryBroker.$inferSelect;
type Grant = typeof repositoryBrokerGrant.$inferSelect;
export function brokerIssuer() {
	return new URL(process.env.API_URL || "http://localhost:4002").origin;
}
function deny(message = "Repository authorization denied"): never {
	throw new HTTPException(403, { message });
}
export async function findBroker(id: string) {
	const b = await db.query.serviceRepositoryBroker.findFirst({ where: { id } });
	if (!b) {
		throw new HTTPException(404, { message: "Repository broker not found" });
	}
	const p = await db.query.project.findFirst({
		where: {
			id: b.projectId,
			organizationId: b.organizationId,
			status: { ne: ProjectStatus.DELETED },
		},
	});
	if (!p) {
		deny();
	}
	return b;
}
export async function authenticateBroker(id: string, secret: string) {
	const b = await findBroker(id);
	if (!equalBrokerSecret(secret, b.serviceTokenHash)) {
		deny();
	}
	return b;
}
export function brokerMetadata(b: Broker) {
	return {
		id: b.id,
		organizationId: b.organizationId,
		projectId: b.projectId,
		nativeClientId: b.nativeClientId,
		issuer: b.issuer,
		version: b.version,
		enabled: b.enabled,
		publishEnabled: b.publishEnabled,
	};
}
export async function configureBroker(
	userId: string,
	org: string,
	projectId: string,
	input: {
		nativeClientId: string;
		serviceSecret: string;
		nativeClientRevision: number;
		enabled: boolean;
		publishEnabled: boolean;
	},
) {
	await assertOrganizationManager(userId, org);
	const p = await db.query.project.findFirst({
		where: {
			id: projectId,
			organizationId: org,
			status: { ne: ProjectStatus.DELETED },
		},
	});
	if (!p) {
		deny();
	}
	const old = await db.query.serviceRepositoryBroker.findFirst({
		where: { projectId },
	});
	const values = {
		nativeClientId: input.nativeClientId,
		nativeClientRevision: input.nativeClientRevision,
		serviceTokenHash: hashBrokerSecret(input.serviceSecret),
		issuer: brokerIssuer(),
		enabled: input.enabled,
		publishEnabled: input.publishEnabled,
		updatedAt: new Date(),
	};
	const [b] = old
		? await db
				.update(serviceRepositoryBroker)
				.set({
					...values,
					version: sql`${serviceRepositoryBroker.version} + 1`,
				})
				.where(sql`${serviceRepositoryBroker.id} = ${old.id}`)
				.returning()
		: await db
				.insert(serviceRepositoryBroker)
				.values({ ...values, organizationId: org, projectId })
				.returning();
	if (old) {
		await db
			.update(repositoryBrokerLease)
			.set({ expiresAt: new Date() })
			.where(
				sql`${repositoryBrokerLease.brokerId} = ${old.id} AND ${repositoryBrokerLease.operation} <> 'bind' AND ${repositoryBrokerLease.revokedAt} IS NULL`,
			);
		await cleanupRepositoryLeases();
	}
	return brokerMetadata(b);
}
export async function eligibleRepositories(ownerUserId: string) {
	const repos = await db.query.repository.findMany({
		where: {
			userId: ownerUserId,
			provider: RepositoryProvider.GITHUB,
			status: RepositoryStatus.ACTIVE,
		},
	});
	const installations = await db.query.githubInstallation.findMany({
		where: {
			userId: ownerUserId,
			deleted: false,
			suspendedAt: { isNull: true },
		},
	});
	const allowed = new Set(installations.map((i) => i.id));
	return repos.filter(
		(r) =>
			r.githubId !== null &&
			r.githubInstallationId &&
			allowed.has(r.githubInstallationId),
	);
}
export async function selectedRepository(g: Grant) {
	if (isCustomerGrant(g)) {
		// GitHub confirmed these facts at consent and confirms them again for every
		// credential (recheckCustomerAccess); customers have no Ploy repository rows.
		const c = g.customerGithub;
		return {
			repo: {
				id: `customer:${g.id}`,
				githubId: c.repositoryId,
				githubInstallationId: String(c.installationId),
				fullName: c.fullName,
				defaultBranch: c.defaultBranch,
				private: c.private,
			},
			installation: { githubInstallationId: c.installationId },
			url: canonicalGitHubUrl(c.fullName),
		};
	}
	if (!g.repositorySnapshot || !g.repositoryId || !g.ownerUserId) {
		deny();
	}
	const repo = (await eligibleRepositories(g.ownerUserId)).find(
		(r) => r.id === g.repositoryId,
	);
	if (
		!repo ||
		repo.githubId !== g.repositorySnapshot.githubId ||
		repo.githubInstallationId !== g.repositorySnapshot.installationId ||
		repo.fullName !== g.repositorySnapshot.fullName
	) {
		deny("Repository connection changed; select it again");
	}
	const installation = await db.query.githubInstallation.findFirst({
		where: {
			id: repo.githubInstallationId,
			userId: g.ownerUserId,
			deleted: false,
			suspendedAt: { isNull: true },
		},
	});
	if (!installation) {
		deny();
	}
	return { repo, installation, url: canonicalGitHubUrl(repo.fullName) };
}
export async function startRepositoryConsent(
	b: Broker,
	ownerUserId: string,
	input: {
		tenantId: string;
		permissions: string[];
		ttlSeconds: number;
		consentTtlSeconds?: number;
	},
) {
	if (
		!b.enabled ||
		(input.permissions.includes("publish") && !b.publishEnabled)
	) {
		deny();
	}
	const secret = randomBytes(32).toString("base64url");
	const consentExpiresAt = new Date(
		Date.now() +
			(input.consentTtlSeconds ?? DEFAULT_CONSENT_TICKET_SECONDS) * 1000,
	);
	const [g] = await db
		.insert(repositoryBrokerGrant)
		.values({
			id: randomUUID(),
			brokerId: b.id,
			brokerVersion: b.version,
			ownerUserId,
			clientId: b.nativeClientId,
			tenantId: input.tenantId,
			permissions: [...new Set(["read", ...input.permissions])],
			consentHash: hashBrokerSecret(secret),
			consentExpiresAt,
			expiresAt: new Date(Date.now() + input.ttlSeconds * 1000),
		})
		.returning();
	return {
		consentId: g.id,
		consentUrl: `${b.issuer}/repository-broker/consent/${g.id}?ticket=${secret}`,
		expiresAt: consentExpiresAt.getTime(),
	};
}
export async function pendingConsent(
	id: string,
	ticket: string,
	ownerUserId: string,
) {
	const g = await db.query.repositoryBrokerGrant.findFirst({
		where: { id, ownerUserId, status: "pending" },
	});
	if (
		!g ||
		!g.consentHash ||
		!equalBrokerSecret(ticket, g.consentHash) ||
		g.consentExpiresAt.getTime() <= Date.now() ||
		g.expiresAt.getTime() <= Date.now()
	) {
		deny("Consent is expired or invalid");
	}
	const b = await findBroker(g.brokerId);
	if (
		!b.enabled ||
		b.version !== g.brokerVersion ||
		b.nativeClientId !== g.clientId ||
		(g.permissions.includes("publish") && !b.publishEnabled)
	) {
		deny();
	}
	return { b, g };
}
export async function approveRepositoryConsent(
	id: string,
	ticket: string,
	ownerUserId: string,
	repositoryId: string,
) {
	const { b, g } = await pendingConsent(id, ticket, ownerUserId);
	const repo = (await eligibleRepositories(ownerUserId)).find(
		(r) => r.id === repositoryId,
	);
	if (!repo || !repo.githubInstallationId || repo.githubId === null) {
		deny();
	}
	const providerRepositoryId = `github_${repo.githubId}`;
	const { updated, superseded } = await db.transaction(async (tx) => {
		const current = await tx.query.serviceRepositoryBroker.findFirst({
			where: { id: b.id, version: b.version, enabled: true },
		});
		if (!current) {
			deny("Service connection changed; request consent again");
		}
		const superseded = await tx
			.update(repositoryBrokerGrant)
			.set({
				status: "revoked",
				version: sql`${repositoryBrokerGrant.version} + 1`,
				consentHash: null,
			})
			.where(
				sql`${repositoryBrokerGrant.brokerId} = ${b.id} AND ${repositoryBrokerGrant.ownerUserId} = ${ownerUserId} AND ${repositoryBrokerGrant.tenantId} = ${g.tenantId} AND ${repositoryBrokerGrant.providerRepositoryId} = ${providerRepositoryId} AND ${repositoryBrokerGrant.status} = 'active'`,
			)
			.returning();
		const [updated] = await tx
			.update(repositoryBrokerGrant)
			.set({
				repositoryId: repo.id,
				providerRepositoryId,
				repositorySnapshot: {
					githubId: repo.githubId!,
					installationId: repo.githubInstallationId!,
					fullName: repo.fullName,
				},
				status: "active",
				consentHash: null,
			})
			.where(
				sql`${repositoryBrokerGrant.id} = ${g.id} AND ${repositoryBrokerGrant.status} = 'pending' AND ${repositoryBrokerGrant.consentHash} = ${g.consentHash}`,
			)
			.returning();
		if (!updated) {
			deny("Consent has already been used");
		}
		return { updated, superseded };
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
	return await repositorySelection(b, updated);
}
/** Ledger owner for a request, from the identity namespace it names. */
async function leaseOwner(
	b: Broker,
	identity: { issuer: string; subject: string },
): Promise<string> {
	if (identity.issuer === b.issuer) {
		return identity.subject;
	}
	if (!(await isCustomerIssuer(b, identity.issuer))) {
		deny();
	}
	return customerOwner(identity);
}
/** Extra mint argument for a customer grant: always the project's own App, never Ploy's. */
export function grantCredentialApp(b: Broker, g: Grant) {
	if (!isCustomerGrant(g)) {
		return undefined;
	}
	const app = customerGrantApp(b, g);
	if (!app) {
		deny("Customer repository access is not configured");
	}
	return { appId: app.appId, privateKey: app.privateKey };
}
export async function repositorySelection(b: Broker, g: Grant) {
	const identity = isCustomerGrant(g)
		? { issuer: g.customerIssuer, subject: g.customerSubject }
		: { issuer: b.issuer, subject: g.ownerUserId! };
	grantCredentialApp(b, g);
	const { repo, url } = await selectedRepository(g);
	const repositoryId = `github_${repo.githubId}`;
	if (g.providerRepositoryId !== repositoryId) {
		deny("Repository identity mapping changed; select it again");
	}
	return {
		repository: {
			id: repositoryId,
			url,
			label: repo.fullName,
			permissions: g.permissions.filter(
				(p): p is "read" | "publish" => p === "read" || p === "publish",
			),
			visibility: repo.private ? ("private" as const) : ("public" as const),
		},
		binding: {
			tenantId: g.tenantId,
			repositoryId,
			url,
			authorizationId: g.id,
			version: g.version,
			identity,
		},
	};
}
export async function authorizeRepository(
	b: Broker,
	input: {
		tenantId: string;
		repositoryId: string;
		authorizationId: string;
		version: number;
		identity: { issuer: string; subject: string };
	},
) {
	const g = await db.query.repositoryBrokerGrant.findFirst({
		where: { id: input.authorizationId, brokerId: b.id },
	});
	if (!g) {
		deny();
	}
	try {
		assertRepositoryGrant(
			b,
			{ ...g, repositoryId: g.providerRepositoryId },
			input,
		);
	} catch {
		deny();
	}
	return { g, selection: await repositorySelection(b, g) };
}
export async function listRepositoryGrants(
	b: Broker,
	tenantId: string,
	identity: { issuer: string; subject: string },
) {
	const customer = identity.issuer !== b.issuer;
	if (customer && customerApp(b.projectId)?.issuer !== identity.issuer) {
		deny();
	}
	const grants = await db.query.repositoryBrokerGrant.findMany({
		where: {
			brokerId: b.id,
			...(customer
				? {
						customerIssuer: identity.issuer,
						customerSubject: identity.subject,
					}
				: { ownerUserId: identity.subject }),
			tenantId,
			status: "active",
			expiresAt: { gt: new Date() },
			brokerVersion: b.version,
			clientId: b.nativeClientId,
		},
	});
	const result = [];
	for (const g of grants) {
		// Connected with an App the project no longer uses.
		if (isCustomerGrant(g) && !customerGrantApp(b, g)) {
			continue;
		}
		result.push(await repositorySelection(b, g));
	}
	return result;
}
export async function issueRepositoryLease(b: Broker, input: LeaseInput) {
	const { g, selection } = await authorizeRepository(b, input);
	try {
		assertLeasePermission(
			b,
			{ ...g, repositoryId: g.providerRepositoryId },
			input,
		);
	} catch {
		deny();
	}
	const { repo, installation } = await selectedRepository(g);
	const app = grantCredentialApp(b, g);
	// Installation tokens are not branch-scoped, so the trusted service enforces its
	// branch policy. Refuse to mint for a command that declares the default branch.
	if (input.command && input.command.branch === repo.defaultBranch) {
		deny("Publishing to the repository default branch is not allowed");
	}
	const scopeHash = taskScopeHash(input);
	const context = {
		brokerId: b.id,
		tenantId: input.tenantId,
		ownerUserId: await leaseOwner(b, input.identity),
		grantId: g.id,
		taskId: input.taskId,
		scopeHash,
	};
	const key = taskBindingKey(b.id, input.taskId);
	await db
		.insert(repositoryBrokerLease)
		.values({
			...context,
			taskBindingKey: key,
			operation: "bind",
			status: "bound",
			expiresAt: g.expiresAt,
		})
		.onConflictDoNothing();
	const binding = await db.query.repositoryBrokerLease.findFirst({
		where: { taskBindingKey: key },
	});
	if (
		!binding ||
		binding.status !== "bound" ||
		binding.scopeHash !== scopeHash ||
		binding.grantId !== g.id
	) {
		deny("Task source or connection changed; create a new task");
	}
	const leaseExpiresAt = Math.min(
		Date.now() + input.ttlSeconds * 1000,
		g.expiresAt.getTime(),
	);
	const operationKey = hashBrokerSecret(
		JSON.stringify([b.id, input.taskId, input.command?.commandId || "read"]),
	);
	const [pending] = await db
		.insert(repositoryBrokerLease)
		.values({
			...context,
			operationKey,
			commandId: input.command?.commandId,
			operation: input.operation,
			commandHash: commandHash(input),
			status: "pending",
			expiresAt: new Date(leaseExpiresAt),
			credentialExpiresAt: new Date(Date.now() + 3900000),
		})
		.onConflictDoNothing()
		.returning();
	const echo = (l: typeof repositoryBrokerLease.$inferSelect) => ({
		...input,
		url: selection.binding.url,
		grantId: l.id,
		token: l.token!,
		leaseExpiresAt: l.expiresAt.getTime(),
		credentialExpiresAt: l.credentialExpiresAt!.getTime(),
	});
	if (!pending) {
		const prior = await db.query.repositoryBrokerLease.findFirst({
			where: { operationKey },
		});
		if (
			prior?.scopeHash === scopeHash &&
			prior.commandHash === commandHash(input) &&
			prior.operation === input.operation &&
			prior.status === "issued" &&
			prior.token &&
			prior.expiresAt.getTime() > Date.now()
		) {
			return echo(prior);
		}
		throw new HTTPException(409, {
			message:
				"Operation already attempted or cancelled; resolve credential cleanup before continuing",
		});
	}
	const admissionTask = await db.query.repositoryBrokerLease.findFirst({
		where: { taskBindingKey: key },
	});
	if (admissionTask?.status !== "bound") {
		await db
			.update(repositoryBrokerLease)
			.set({
				status: "revoked",
				revokedAt: new Date(),
				credentialExpiresAt: null,
			})
			.where(sql`${repositoryBrokerLease.id} = ${pending.id}`);
		deny("Task cancelled before provider admission");
	}
	let credential: Awaited<ReturnType<typeof issueSelectedRepositoryCredential>>;
	try {
		credential = await issueSelectedRepositoryCredential(
			installation.githubInstallationId,
			repo.githubId!,
			input.operation,
			pending.credentialExpiresAt!.getTime() - 3780000,
			...(app ? [app] : []),
		);
	} catch (error) {
		if (
			error instanceof Error &&
			error.name === "RepositoryCredentialNotIssued"
		) {
			await db
				.update(repositoryBrokerLease)
				.set({
					status: "revoked",
					revokedAt: new Date(),
					expiresAt: new Date(),
					credentialExpiresAt: null,
				})
				.where(sql`${repositoryBrokerLease.id} = ${pending.id}`);
			// The App was uninstalled: the installation is gone for good.
			if (isCustomerGrant(g) && "status" in error && error.status === 404) {
				await endCustomerGrant(g);
			}
			throw new HTTPException(503, {
				message:
					"Selected-repository credential admission unavailable; no credential was issued",
			});
		}
		await db
			.update(repositoryBrokerLease)
			.set({ status: "uncertain", expiresAt: new Date() })
			.where(sql`${repositoryBrokerLease.id} = ${pending.id}`);
		throw new HTTPException(503, {
			message:
				"Provider credential outcome uncertain; do not reissue, resolve cleanup first",
		});
	}
	try {
		const [issued] = await db
			.update(repositoryBrokerLease)
			.set({
				status: "issued",
				token: credential.token,
				credentialExpiryObserved: true,
				credentialExpiresAt: new Date(credential.credentialExpiresAt),
			})
			.where(
				sql`${repositoryBrokerLease.id} = ${pending.id} AND ${repositoryBrokerLease.status} = 'pending'`,
			)
			.returning();
		if (!issued) {
			await db
				.update(repositoryBrokerLease)
				.set({
					token: credential.token,
					credentialExpiryObserved: true,
					credentialExpiresAt: new Date(credential.credentialExpiresAt),
					expiresAt: new Date(),
				})
				.where(sql`${repositoryBrokerLease.id} = ${pending.id}`);
			await revokeRepositoryLease(b.id, pending.id);
			deny("Operation cancelled during credential issuance");
		}
		const current = await findBroker(b.id);
		if (isCustomerGrant(g)) {
			await recheckCustomerAccess(g, credential.token, input.command);
		}
		await authorizeRepository(current, input);
		const task = await db.query.repositoryBrokerLease.findFirst({
			where: { taskBindingKey: key },
		});
		if (task?.status !== "bound" || Date.now() >= leaseExpiresAt) {
			deny("Admission lease expired or task cancelled");
		}
		return echo(issued);
	} catch (error) {
		const revoked = await revokeSelectedRepositoryCredential(
			credential.token,
		).catch(() => false);
		await db
			.update(repositoryBrokerLease)
			.set({
				status: revoked ? "revoked" : "revocation_pending",
				token: revoked ? null : credential.token,
				revokedAt: revoked ? new Date() : null,
				credentialExpiryObserved: true,
				credentialExpiresAt: new Date(credential.credentialExpiresAt),
				expiresAt: new Date(),
			})
			.where(sql`${repositoryBrokerLease.id} = ${pending.id}`)
			.catch(() => undefined);
		if (
			isCustomerGrant(g) &&
			error instanceof HTTPException &&
			error.status === 403
		) {
			throw error;
		}
		throw new HTTPException(503, {
			message:
				"Credential admission interrupted; resolve cleanup before continuing",
		});
	}
}
export async function revokeRepositoryLease(brokerId: string, id: string) {
	let lease = await db.query.repositoryBrokerLease.findFirst({
		where: { id, brokerId },
	});
	if (!lease || lease.operation === "bind") {
		throw new HTTPException(404, { message: "Lease not found" });
	}
	if (lease.revokedAt || lease.status === "revoked") {
		const uncertain =
			lease.publicationStatus === "creating" ||
			lease.publicationStatus === "uncertain";
		return { revoked: true, pending: uncertain, uncertain };
	}
	const [fenced] = await db
		.update(repositoryBrokerLease)
		.set({
			expiresAt: new Date(),
			status: "revocation_pending",
			nextCleanupAt: new Date(Date.now() + 30000),
		})
		.where(
			sql`${repositoryBrokerLease.id} = ${id} AND ${repositoryBrokerLease.revokedAt} IS NULL`,
		)
		.returning();
	const currentLease =
		fenced ??
		(await db.query.repositoryBrokerLease.findFirst({
			where: { id, brokerId },
		}));
	if (!currentLease) {
		throw new HTTPException(409, {
			message:
				"Credential cleanup state changed; revocation is not acknowledged",
		});
	}
	lease = currentLease;
	if (lease.revokedAt || lease.status === "revoked") {
		const uncertain =
			lease.publicationStatus === "creating" ||
			lease.publicationStatus === "uncertain";
		return { revoked: true, pending: uncertain, uncertain };
	}
	const publicationUncertain =
		lease.publicationStatus === "creating" ||
		lease.publicationStatus === "uncertain";
	if (
		!lease.token &&
		(!lease.credentialExpiryObserved ||
			(lease.credentialExpiresAt &&
				lease.credentialExpiresAt.getTime() > Date.now()))
	) {
		return {
			revoked: false,
			pending: true,
			uncertain: true,
			safeAfter: lease.credentialExpiresAt?.getTime(),
		};
	}
	const expired =
		lease.credentialExpiryObserved &&
		!!lease.credentialExpiresAt &&
		lease.credentialExpiresAt.getTime() <= Date.now();
	const revoked =
		expired ||
		(!!lease.token &&
			(await revokeSelectedRepositoryCredential(lease.token).catch(
				() => false,
			)));
	if (revoked) {
		await db
			.update(repositoryBrokerLease)
			.set({ status: "revoked", revokedAt: new Date(), token: null })
			.where(sql`${repositoryBrokerLease.id} = ${id}`);
	}
	return {
		revoked,
		pending: !revoked || publicationUncertain,
		uncertain: !lease.token || publicationUncertain,
		...(lease.credentialExpiresAt
			? { safeAfter: lease.credentialExpiresAt.getTime() }
			: {}),
	};
}
export async function revokeRepositoryGrant(
	b: Broker,
	id: string,
	ownerUserId: string,
) {
	const [g] = await db
		.update(repositoryBrokerGrant)
		.set({
			status: "revoked",
			version: sql`${repositoryBrokerGrant.version} + 1`,
			consentHash: null,
		})
		.where(
			sql`${repositoryBrokerGrant.id} = ${id} AND ${repositoryBrokerGrant.brokerId} = ${b.id} AND ${repositoryBrokerGrant.ownerUserId} = ${ownerUserId}`,
		)
		.returning();
	if (!g) {
		deny();
	}
	const leases = await db.query.repositoryBrokerLease.findMany({
		where: {
			grantId: id,
			revokedAt: { isNull: true },
			operation: { ne: "bind" },
		},
	});
	const result = await Promise.all(
		leases.map((l) => revokeRepositoryLease(b.id, l.id)),
	);
	return { revoked: true, pending: result.some((r) => r.pending) };
}
export async function cleanupRepositoryLeases() {
	const leases = await db.query.repositoryBrokerLease.findMany({
		where: {
			revokedAt: { isNull: true },
			operation: { ne: "bind" },
			expiresAt: { lte: new Date() },
			nextCleanupAt: { lte: new Date() },
		},
		limit: 100,
	});
	const results = await Promise.all(
		leases.map((l) => revokeRepositoryLease(l.brokerId, l.id)),
	);
	return {
		attempted: results.length,
		pending: results.filter((r) => r.pending).length,
	};
}

export async function createBrokerPullRequest(b: Broker, input: LeaseInput) {
	if (
		input.operation !== "pr" ||
		!input.command?.base ||
		!input.command.title
	) {
		deny("Typed PR command required");
	}
	const lease = await issueRepositoryLease(b, input);
	const [claim] = await db
		.update(repositoryBrokerLease)
		.set({ publicationStatus: "checking" })
		.where(
			sql`${repositoryBrokerLease.id} = ${lease.grantId} AND ${repositoryBrokerLease.publicationStatus} IS NULL`,
		)
		.returning()
		.catch(async () => {
			await finalizeKnownRepositoryLease(
				lease.grantId,
				lease.token,
				lease.credentialExpiresAt,
			);
			throw new HTTPException(503, {
				message:
					"Publication admission could not be recorded; inspect command status before retrying",
			});
		});
	if (!claim) {
		throw new HTTPException(409, {
			message:
				"Publication command already admitted; inspect command status, do not replay it",
		});
	}
	let result: { number: number; url: string } | undefined;
	let failure: Error | undefined;
	let dispatched = false;
	try {
		const { g } = await authorizeRepository(await findBroker(b.id), input);
		const { repo } = await selectedRepository(g);
		const api = `https://api.github.com/repos/${repo.fullName}`;
		const headers = {
			Authorization: `Bearer ${lease.token}`,
			Accept: "application/vnd.github+json",
			"X-GitHub-Api-Version": "2022-11-28",
			"Content-Type": "application/json",
		};
		const get = async (path: string): Promise<unknown> => {
			const r = await fetch(`${api}${path}`, {
				headers,
				signal: AbortSignal.timeout(10000),
				redirect: "error",
			});
			if (!r.ok) {
				throw new HTTPException(409, {
					message: "Repository head or base cannot be verified",
				});
			}
			return await r.json();
		};
		const metadata = (await get("")) as { id?: number; full_name?: string };
		if (
			metadata.id !== repo.githubId ||
			metadata.full_name?.toLowerCase() !== repo.fullName.toLowerCase()
		) {
			deny("Repository identity changed");
		}
		const head = (await get(
			`/git/ref/heads/${encodeURIComponent(input.command.branch)}`,
		)) as { object?: { sha?: string; type?: string } };
		const base = (await get(
			`/git/ref/heads/${encodeURIComponent(input.command.base)}`,
		)) as { object?: { sha?: string; type?: string } };
		if (
			head.object?.sha !== input.command.expectedRevision ||
			head.object.type !== "commit" ||
			!base.object?.sha ||
			base.object.type !== "commit"
		) {
			throw new HTTPException(409, {
				message: "Published branch head changed",
			});
		}
		const comparison = (await get(
			`/compare/${input.revision}...${input.command.expectedRevision}`,
		)) as { status?: string };
		if (!["ahead", "identical"].includes(comparison.status || "")) {
			deny("Published head is not descended from the task source");
		}
		const publication = await dispatchBrokerPullRequest(
			b,
			input,
			lease,
			repo,
			headers,
			() => {
				dispatched = true;
			},
		);
		result = { number: publication.number, url: publication.url };
		if (!publication.headMatches) {
			throw new HTTPException(409, {
				message:
					"Pull request exists but its head or base changed; inspect command status before proceeding",
			});
		}
	} catch (error) {
		await db
			.update(repositoryBrokerLease)
			.set({ publicationStatus: dispatched ? "uncertain" : "cancelled" })
			.where(
				sql`${repositoryBrokerLease.id} = ${lease.grantId} AND ${repositoryBrokerLease.publicationResult} IS NULL`,
			)
			.catch(() => undefined);
		failure =
			error instanceof HTTPException
				? error
				: new HTTPException(502, {
						message:
							"GitHub publication failed; inspect the repository before retrying",
					});
	}
	const revocation = await finalizeKnownRepositoryLease(
		lease.grantId,
		lease.token,
		lease.credentialExpiresAt,
	);
	if (failure) {
		throw failure;
	}
	return { pullRequest: result!, revocation };
}

export async function revokeRepositoryCommand(
	b: Broker,
	input: {
		tenantId: string;
		identity: { issuer: string; subject: string };
		taskId: string;
		commandId?: string;
	},
) {
	const ownerUserId = await leaseOwner(b, input.identity);
	if (!input.commandId) {
		const key = taskBindingKey(b.id, input.taskId);
		await db
			.insert(repositoryBrokerLease)
			.values({
				brokerId: b.id,
				tenantId: input.tenantId,
				ownerUserId,
				grantId: "cancelled",
				taskId: input.taskId,
				taskBindingKey: key,
				scopeHash: "revoked",
				status: "revoked",
				operation: "bind",
				expiresAt: new Date(),
				revokedAt: new Date(),
			})
			.onConflictDoNothing();
		const binding = await db.query.repositoryBrokerLease.findFirst({
			where: { taskBindingKey: key },
		});
		if (
			!binding ||
			binding.tenantId !== input.tenantId ||
			binding.ownerUserId !== ownerUserId
		) {
			deny();
		}
		await db
			.update(repositoryBrokerLease)
			.set({ status: "revoked", revokedAt: new Date() })
			.where(sql`${repositoryBrokerLease.id} = ${binding.id}`);
	}
	const operationKey = hashBrokerSecret(
		JSON.stringify([b.id, input.taskId, input.commandId || "read"]),
	);
	if (input.commandId) {
		await db
			.insert(repositoryBrokerLease)
			.values({
				brokerId: b.id,
				tenantId: input.tenantId,
				ownerUserId,
				grantId: "cancelled",
				taskId: input.taskId,
				operationKey,
				commandId: input.commandId,
				scopeHash: "revoked",
				status: "revoked",
				operation: "cancel",
				expiresAt: new Date(),
				revokedAt: new Date(),
			})
			.onConflictDoNothing();
	}
	if (input.commandId) {
		const operation = await db.query.repositoryBrokerLease.findFirst({
			where: { operationKey },
		});
		if (
			!operation ||
			operation.tenantId !== input.tenantId ||
			operation.ownerUserId !== ownerUserId
		) {
			deny();
		}
	}
	const leases = await db.query.repositoryBrokerLease.findMany({
		where: {
			brokerId: b.id,
			tenantId: input.tenantId,
			ownerUserId,
			taskId: input.taskId,
			operation: { ne: "bind" },
			...(input.commandId ? { commandId: input.commandId } : {}),
		},
	});
	const results = await Promise.all(
		leases.map((l) => revokeRepositoryLease(b.id, l.id)),
	);
	return {
		revoked: results.every((r) => r.revoked),
		pending: results.some((r) => r.pending),
		uncertain: results.some((r) => r.uncertain),
		safeAfter: Math.max(
			0,
			...results.map((r) => ("safeAfter" in r ? r.safeAfter || 0 : 0)),
		),
	};
}

export async function repositoryCommandStatus(
	b: Broker,
	input: {
		tenantId: string;
		identity: { issuer: string; subject: string };
		taskId: string;
		commandId: string;
	},
) {
	const ownerUserId = await leaseOwner(b, input.identity);
	const operationKey = hashBrokerSecret(
		JSON.stringify([b.id, input.taskId, input.commandId]),
	);
	const lease = await db.query.repositoryBrokerLease.findFirst({
		where: {
			operationKey,
			brokerId: b.id,
			tenantId: input.tenantId,
			ownerUserId,
		},
	});
	if (!lease) {
		throw new HTTPException(404, { message: "Command not recorded" });
	}
	return {
		grantId: lease.id,
		status: lease.status,
		publicationStatus: lease.publicationStatus,
		publicationResult: lease.publicationResult,
		leaseExpiresAt: lease.expiresAt.getTime(),
		credentialExpiresAt: lease.credentialExpiresAt?.getTime() ?? null,
		credentialExpiryObserved: lease.credentialExpiryObserved,
	};
}

async function finalizeKnownRepositoryLease(
	id: string,
	token: string,
	observedExpiry: number,
) {
	const revoked =
		observedExpiry <= Date.now() ||
		(await revokeSelectedRepositoryCredential(token).catch(() => false));
	await db
		.update(repositoryBrokerLease)
		.set({
			status: revoked ? "revoked" : "revocation_pending",
			revokedAt: revoked ? new Date() : null,
			token: revoked ? null : token,
			credentialExpiryObserved: true,
			credentialExpiresAt: new Date(observedExpiry),
			expiresAt: new Date(),
			nextCleanupAt: new Date(Date.now() + 30000),
		})
		.where(sql`${repositoryBrokerLease.id} = ${id}`)
		.catch(() => undefined);
	return { revoked, pending: !revoked };
}

type IssuedRepositoryLease = Awaited<ReturnType<typeof issueRepositoryLease>>;
async function assertPublicationDispatchCurrent(
	b: Broker,
	input: LeaseInput,
	lease: IssuedRepositoryLease,
	phase: "checking" | "creating",
	expected: Awaited<ReturnType<typeof selectedRepository>>["repo"],
) {
	const current = await findBroker(b.id);
	if (
		!current.enabled ||
		!current.publishEnabled ||
		current.version !== b.version ||
		current.nativeClientId !== b.nativeClientId ||
		current.nativeClientRevision !== b.nativeClientRevision ||
		current.issuer !== brokerIssuer()
	) {
		deny("Service connection changed before publication");
	}
	const organization = await db.query.organization.findFirst({
		where: { id: current.organizationId },
	});
	if (!organization || organization.status !== "active") {
		deny("Service organization changed before publication");
	}
	const client = await db.query.nativeOauthClient.findFirst({
		where: {
			clientId: current.nativeClientId,
			organizationId: current.organizationId,
			revision: current.nativeClientRevision,
			deletedAt: { isNull: true },
		},
	});
	if (!client) {
		deny("Native client connection changed before publication");
	}
	const { g } = await authorizeRepository(current, input);
	try {
		assertLeasePermission(
			current,
			{ ...g, repositoryId: g.providerRepositoryId },
			input,
		);
	} catch {
		deny();
	}
	const { repo } = await selectedRepository(g);
	if (
		repo.id !== expected.id ||
		repo.githubId !== expected.githubId ||
		repo.githubInstallationId !== expected.githubInstallationId ||
		repo.fullName !== expected.fullName
	) {
		deny("Repository connection changed before publication");
	}
	const binding = await db.query.repositoryBrokerLease.findFirst({
		where: { taskBindingKey: taskBindingKey(b.id, input.taskId) },
	});
	const operation = await db.query.repositoryBrokerLease.findFirst({
		where: { id: lease.grantId, brokerId: b.id },
	});
	const scopeHash = taskScopeHash(input);
	const ownerUserId = await leaseOwner(b, input.identity);
	if (
		!binding ||
		binding.status !== "bound" ||
		binding.revokedAt ||
		binding.scopeHash !== scopeHash ||
		binding.grantId !== g.id ||
		binding.tenantId !== input.tenantId ||
		binding.ownerUserId !== ownerUserId ||
		!operation ||
		operation.status !== "issued" ||
		operation.revokedAt ||
		operation.publicationStatus !== phase ||
		operation.scopeHash !== scopeHash ||
		operation.grantId !== g.id ||
		operation.taskId !== input.taskId ||
		operation.tenantId !== input.tenantId ||
		operation.ownerUserId !== ownerUserId ||
		operation.operation !== "pr" ||
		operation.commandHash !== commandHash(input) ||
		operation.commandId !== input.command?.commandId ||
		operation.token !== lease.token ||
		operation.expiresAt.getTime() <= Date.now() ||
		!operation.credentialExpiryObserved ||
		!operation.credentialExpiresAt ||
		operation.credentialExpiresAt.getTime() <= Date.now()
	) {
		deny("Publication cancelled, expired or fenced before dispatch");
	}
}
async function dispatchBrokerPullRequest(
	b: Broker,
	input: LeaseInput,
	lease: IssuedRepositoryLease,
	expected: Awaited<ReturnType<typeof selectedRepository>>["repo"],
	headers: Record<string, string>,
	markDispatched: () => void,
) {
	return await withRepositoryBrokerConnection(b.id, async (fenceSignal) => {
		await assertPublicationDispatchCurrent(
			b,
			input,
			lease,
			"checking",
			expected,
		);
		// Commit intent before the transaction: rollback or a crash must not reopen dispatch.
		const [intent] = await db
			.update(repositoryBrokerLease)
			.set({ publicationStatus: "creating" })
			.where(
				sql`${repositoryBrokerLease.id} = ${lease.grantId} AND ${repositoryBrokerLease.status} = 'issued' AND ${repositoryBrokerLease.revokedAt} IS NULL AND ${repositoryBrokerLease.publicationStatus} = 'checking'`,
			)
			.returning();
		if (!intent) {
			deny("Publication cancelled before dispatch intent");
		}
		// Revocation/configuration writes contend on these rows. All helpers use this same client.
		return await db.transaction(async (tx) => {
			await tx.execute(
				sql`SELECT client_id FROM native_oauth_client WHERE client_id = ${b.nativeClientId} FOR SHARE`,
			);
			await tx.execute(
				sql`SELECT id FROM organization WHERE id = ${b.organizationId} FOR SHARE`,
			);
			await tx.execute(
				sql`SELECT id FROM project WHERE id = ${b.projectId} FOR SHARE`,
			);
			await tx.execute(
				sql`SELECT id FROM service_repository_broker WHERE id = ${b.id} FOR SHARE`,
			);
			await tx.execute(
				sql`SELECT id FROM repository_broker_grant WHERE id = ${input.authorizationId} FOR SHARE`,
			);
			await tx.execute(
				sql`SELECT id FROM repository_broker_lease WHERE task_binding_key = ${taskBindingKey(b.id, input.taskId)} FOR UPDATE`,
			);
			await tx.execute(
				sql`SELECT id FROM repository_broker_lease WHERE id = ${lease.grantId} FOR UPDATE`,
			);
			await tx.execute(
				sql`SELECT id FROM github_installation WHERE id = ${expected.githubInstallationId} FOR SHARE`,
			);
			await tx.execute(
				sql`SELECT id FROM repository WHERE id = ${expected.id} FOR SHARE`,
			);
			await assertPublicationDispatchCurrent(
				b,
				input,
				lease,
				"creating",
				expected,
			);
			const command = input.command!;
			if (fenceSignal.aborted) {
				deny("Publication fence connection lost before dispatch");
			}
			markDispatched();
			const response = await fetch(
				`https://api.github.com/repos/${expected.fullName}/pulls`,
				{
					method: "POST",
					headers,
					body: JSON.stringify({
						title: command.title,
						body: command.body || "",
						head: command.branch,
						base: command.base,
						...(command.draft === undefined ? {} : { draft: command.draft }),
					}),
					redirect: "error",
					signal: AbortSignal.any([fenceSignal, AbortSignal.timeout(15000)]),
				},
			);
			if (!response.ok) {
				throw new HTTPException(409, {
					message: "Pull request outcome requires inspection before retrying",
				});
			}
			const value = z
				.object({
					number: z.number().int().positive(),
					html_url: z.string().url(),
					head: z
						.object({
							sha: z.string(),
							ref: z.string(),
							repo: z.object({ id: z.number() }),
						})
						.optional(),
					base: z.object({ ref: z.string() }).optional(),
				})
				.parse(await response.json());
			const url = new URL(value.html_url);
			if (
				url.origin !== "https://github.com" ||
				url.username ||
				url.password ||
				url.search ||
				url.hash ||
				url.pathname.toLowerCase() !==
					`/${expected.fullName.toLowerCase()}/pull/${value.number}`
			) {
				throw new HTTPException(502, {
					message: "Invalid pull request response",
				});
			}
			const matches =
				value.head?.sha === command.expectedRevision &&
				value.head?.ref === command.branch &&
				value.head?.repo?.id === expected.githubId &&
				value.base?.ref === command.base;
			const result = { number: value.number, url: value.html_url };
			await db
				.update(repositoryBrokerLease)
				.set({
					publicationStatus: matches ? "created" : "head_changed",
					publicationResult: {
						...result,
						headSha: value.head?.sha || "unknown",
						base: command.base!,
					},
				})
				.where(sql`${repositoryBrokerLease.id} = ${lease.grantId}`);
			return { ...result, headMatches: matches };
		});
	});
}
