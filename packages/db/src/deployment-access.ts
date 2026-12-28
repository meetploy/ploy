import { createHash, randomBytes } from "node:crypto";

import { and, eq, lt } from "drizzle-orm";

import { db } from "./db.js";
import {
	DeploymentAccessTokenKind,
	DnsManagementMode,
	OrganizationStatus,
	ProjectStatus,
	deploymentAccessToken,
} from "./schema.js";

/**
 * Sign-in to a protected deployment.
 *
 * The dashboard issues a single-use code for one host once the user is known
 * to belong to the project's organization. The deployment host trades that
 * code for a session it keeps in a host-only cookie, and checks the session
 * (and the membership behind it) on every request it serves.
 */

export const DEPLOYMENT_ACCESS_CODE_TTL_MS = 2 * 60 * 1000;
export const DEPLOYMENT_ACCESS_SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export interface DeploymentAccessScope {
	projectId: string;
	host: string;
}

export interface DeploymentAccessUser {
	userId: string;
	email: string;
}

function hashToken(token: string): string {
	return createHash("sha256").update(token).digest("hex");
}

async function issueToken(
	kind: DeploymentAccessTokenKind,
	userId: string,
	scope: DeploymentAccessScope,
	ttlMs: number,
	writer: Pick<typeof db, "insert"> = db,
): Promise<string> {
	const token = randomBytes(32).toString("base64url");
	await writer.insert(deploymentAccessToken).values({
		tokenHash: hashToken(token),
		kind,
		projectId: scope.projectId,
		userId,
		host: scope.host.toLowerCase(),
		expiresAt: new Date(Date.now() + ttlMs),
	});
	return token;
}

export async function issueDeploymentAccessCode(
	userId: string,
	scope: DeploymentAccessScope,
): Promise<string> {
	// Sign-ins are rare, so they also sweep what has expired since the last.
	await db
		.delete(deploymentAccessToken)
		.where(lt(deploymentAccessToken.expiresAt, new Date()));
	return await issueToken(
		DeploymentAccessTokenKind.CODE,
		userId,
		scope,
		DEPLOYMENT_ACCESS_CODE_TTL_MS,
	);
}

/**
 * Trade a code for a session on the host it was issued for. The code is
 * deleted whatever the outcome, so it can be presented once. Both happen in one
 * transaction, so signing the user out covers an exchange in progress.
 */
export async function exchangeDeploymentAccessCode(
	code: string,
	scope: DeploymentAccessScope,
): Promise<{ token: string; user: DeploymentAccessUser } | null> {
	return await db.transaction(async (tx) => {
		const [row] = await tx
			.delete(deploymentAccessToken)
			.where(
				and(
					eq(deploymentAccessToken.tokenHash, hashToken(code)),
					eq(deploymentAccessToken.kind, DeploymentAccessTokenKind.CODE),
				),
			)
			.returning();

		if (!row || !matchesScope(row, scope)) {
			return null;
		}

		const user = await findDeploymentAccessUser(
			row.userId,
			scope.projectId,
			tx,
		);
		if (!user) {
			return null;
		}

		const token = await issueToken(
			DeploymentAccessTokenKind.SESSION,
			row.userId,
			scope,
			DEPLOYMENT_ACCESS_SESSION_TTL_MS,
			tx,
		);
		return { token, user };
	});
}

/**
 * The user behind a session, while it is unexpired, was issued for this host
 * and the user still belongs to the project's organization.
 */
export async function verifyDeploymentAccessSession(
	token: string,
	scope: DeploymentAccessScope,
): Promise<DeploymentAccessUser | null> {
	const row = await db.query.deploymentAccessToken.findFirst({
		where: {
			tokenHash: hashToken(token),
			kind: DeploymentAccessTokenKind.SESSION,
		},
	});

	if (!row || !matchesScope(row, scope)) {
		return null;
	}

	return await findDeploymentAccessUser(row.userId, scope.projectId);
}

export async function revokeDeploymentAccessSession(
	token: string,
): Promise<void> {
	await db
		.delete(deploymentAccessToken)
		.where(
			and(
				eq(deploymentAccessToken.tokenHash, hashToken(token)),
				eq(deploymentAccessToken.kind, DeploymentAccessTokenKind.SESSION),
			),
		);
}

function matchesScope(
	row: { projectId: string; host: string; expiresAt: Date },
	scope: DeploymentAccessScope,
): boolean {
	return (
		row.projectId === scope.projectId &&
		row.host === scope.host.toLowerCase() &&
		row.expiresAt.getTime() > Date.now()
	);
}

/**
 * Any role in the project's organization grants access, viewers included:
 * seeing a deployment is what the dashboard already lets them do.
 */
export async function findDeploymentAccessUser(
	userId: string,
	projectId: string,
	reader: Pick<typeof db, "query"> = db,
): Promise<DeploymentAccessUser | null> {
	const project = await reader.query.project.findFirst({
		where: {
			id: projectId,
			status: { ne: ProjectStatus.DELETED },
			organization: { status: OrganizationStatus.ACTIVE },
		},
		columns: { organizationId: true },
	});
	if (!project) {
		return null;
	}

	const membership = await reader.query.userOrganization.findFirst({
		where: { userId, organizationId: project.organizationId },
		columns: { id: true },
		with: { user: { columns: { email: true } } },
	});
	if (!membership?.user) {
		return null;
	}

	return { userId, email: membership.user.email };
}

/**
 * Whether a project's deployments are served on `hostname`: its production,
 * branch or commit URL under the platform domain, one of its custom domains, or
 * an organization DNS record routed to it. Sign-in codes are only ever sent to
 * such a host, so a code can never be handed to a host someone else controls.
 */
export async function isProjectHostname(
	project: { id: string; deploymentUrl: string },
	hostname: string,
	platformDomain: string,
): Promise<boolean> {
	const host = hostname.toLowerCase();
	const suffix = `.${platformDomain.toLowerCase()}`;

	if (host.endsWith(suffix)) {
		const label = host.slice(0, -suffix.length);
		if (label.includes(".")) {
			return false;
		}
		if (label.includes("---")) {
			return label.split("---")[0] === project.deploymentUrl;
		}
		if (label.includes("--")) {
			const deployment = await db.query.deployment.findFirst({
				where: { url: label, projectId: project.id },
				columns: { id: true },
			});
			return deployment !== undefined;
		}
		return label === project.deploymentUrl;
	}

	const customDomain = await db.query.customDomain.findFirst({
		where: { domain: host, projectId: project.id },
		columns: { id: true },
	});
	if (customDomain) {
		return true;
	}

	const records = await db.query.dnsRecord.findMany({
		where: { projectId: project.id, ployRouting: true },
		columns: { name: true },
		with: {
			organizationDomain: {
				columns: { domain: true, nsVerified: true, dnsManagementMode: true },
			},
		},
	});
	return records.some(
		(record) =>
			record.organizationDomain?.nsVerified === true &&
			record.organizationDomain.dnsManagementMode ===
				DnsManagementMode.PLOY_MANAGED &&
			(record.name === "@"
				? record.organizationDomain.domain
				: `${record.name}.${record.organizationDomain.domain}`
			).toLowerCase() === host,
	);
}
