import { HTTPException } from "hono/http-exception";

import {
	db,
	repositoryBrokerGrant,
	repositoryBrokerLease,
	sql,
} from "@meetploy/db";

import { customerApp } from "./repository-broker-customer-app.js";
import { confirmRepositoryAccess } from "./repository-broker-customer-github.js";

import type { CustomerApp } from "./repository-broker-customer-app.js";
import type { serviceRepositoryBroker } from "@meetploy/db";

type Broker = Pick<
	typeof serviceRepositoryBroker.$inferSelect,
	"id" | "projectId"
>;
type Grant = typeof repositoryBrokerGrant.$inferSelect;
type SQL = ReturnType<typeof sql>;
export type CustomerGrant = Grant & {
	customerIssuer: string;
	customerSubject: string;
	customerGithub: NonNullable<Grant["customerGithub"]>;
};

export function isCustomerGrant(g: Grant): g is CustomerGrant {
	return !!g.customerIssuer && !!g.customerSubject && !!g.customerGithub;
}

/** The App a customer grant was made with, or null once the project no longer uses it. */
export function customerGrantApp(
	b: Broker,
	g: CustomerGrant,
): CustomerApp | null {
	const app = customerApp(b.projectId);
	return app?.appId === g.customerGithub.appId &&
		app.issuer === g.customerIssuer
		? app
		: null;
}

/** Ledger owner of a customer; ":" keeps it apart from every Ploy user ID. */
export function customerOwner(identity: {
	issuer: string;
	subject: string;
}): string {
	return `customer:${identity.issuer}#${identity.subject}`;
}
export async function isCustomerIssuer(
	b: Broker,
	issuer: string,
): Promise<boolean> {
	// Cleanup must keep working after the App configuration was removed.
	return (
		customerApp(b.projectId)?.issuer === issuer ||
		!!(await db.query.repositoryBrokerGrant.findFirst({
			where: { brokerId: b.id, customerIssuer: issuer },
		}))
	);
}

/** Ends matching customer grants, confirmed or not, and hands their live credentials to the cleanup worker. */
export async function revokeCustomerGrants(where: SQL): Promise<number> {
	const revoked = await db
		.update(repositoryBrokerGrant)
		.set({
			status: "revoked",
			version: sql`${repositoryBrokerGrant.version} + 1`,
			consentHash: null,
		})
		.where(
			sql`${repositoryBrokerGrant.customerSubject} IS NOT NULL AND ${repositoryBrokerGrant.status} IN ('active', 'pending') AND ${where}`,
		)
		.returning();
	for (const g of revoked) {
		await db
			.update(repositoryBrokerLease)
			.set({ expiresAt: new Date(), nextCleanupAt: new Date() })
			.where(
				sql`${repositoryBrokerLease.grantId} = ${g.id} AND ${repositoryBrokerLease.operation} <> 'bind' AND ${repositoryBrokerLease.revokedAt} IS NULL`,
			);
	}
	return revoked.length;
}
export async function endCustomerGrant(g: CustomerGrant): Promise<never> {
	await revokeCustomerGrants(sql`${repositoryBrokerGrant.id} = ${g.id}`);
	throw new HTTPException(403, {
		message: "GitHub no longer allows this repository; connect it again",
	});
}

/**
 * Runs for every credential before it leaves Ploy: the connecting GitHub user
 * must still have access. The caller revokes the credential when this throws.
 */
export async function recheckCustomerAccess(
	g: CustomerGrant,
	token: string,
	command?: { branch: string },
): Promise<void> {
	const { allowed, defaultBranch } = await confirmRepositoryAccess(
		token,
		g.customerGithub,
		!!command,
	);
	if (!allowed) {
		await endCustomerGrant(g);
	}
	if (command && command.branch === defaultBranch) {
		throw new HTTPException(403, {
			message: "Publishing to the repository default branch is not allowed",
		});
	}
}
