import { randomUUID } from "node:crypto";

import { z } from "zod";

import { apiAuth } from "@/auth/config.js";
import { assertOrganizationManager } from "@/middleware/organization-role.js";

import { db, pool } from "@meetploy/db";
import { readResourceOwnerDatabaseSnapshot } from "@meetploy/db/resource-owner-scope";
import {
	resourceOwnerGrantSchema,
	resourceOwnerProjectionFromFacts,
} from "@meetploy/sandbox-core/resource-owner";

import type { ResourceOwnerGrant } from "@meetploy/sandbox-core/resource-owner";

const revision = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER);
const selection = z
	.object({
		organizationId: z.string().min(1).max(256),
		projectId: z.string().min(1).max(256),
		confirmation: z.string(),
		expectedPolicyRevision: revision,
		expectedGrantRevision: revision.nullable(),
		backend: resourceOwnerGrantSchema.shape.backend,
		native: z
			.object({
				accountId: z.string().min(1).max(256),
				organizationId: z.string().min(1).max(256),
			})
			.strict(),
	})
	.strict();
const revokeSelection = selection.omit({ backend: true, native: true });
function denied(): never {
	throw Error("RESOURCE_OWNER_GRANT_DENIED");
}
export async function authenticatedResourceOwnerSession(request: Request) {
	if (request.method !== "POST") {
		return denied();
	}
	const authorization = request.headers.get("authorization");
	if (authorization !== null) {
		if (!authorization.startsWith("Bearer ") || authorization.length > 4103) {
			return denied();
		}
		const session = await db.query.session.findFirst({
			where: { token: authorization.slice(7) },
		});
		if (!session || session.expiresAt <= new Date()) {
			return denied();
		}
		const user = await db.query.user.findFirst({
			where: { id: session.userId },
		});
		if (!user) {
			return denied();
		}
		return { userId: user.id, sessionId: session.id };
	}
	// Unmounted service; retain browser CSRF protection if called by a future authenticated handler.
	if (request.headers.get("origin") !== new URL(request.url).origin) {
		return denied();
	}
	const session = await apiAuth.api.getSession({ headers: request.headers });
	if (
		!session?.user ||
		!session.session?.id ||
		session.session.expiresAt <= new Date()
	) {
		return denied();
	}
	return { userId: session.user.id, sessionId: session.session.id };
}
async function writeGrant(
	request: Request,
	raw: unknown,
	revoke: boolean,
): Promise<ResourceOwnerGrant> {
	const input = revoke ? revokeSelection.parse(raw) : selection.parse(raw);
	if (input.confirmation !== input.projectId) {
		return denied();
	}
	const actor = await authenticatedResourceOwnerSession(request);
	const membership = await assertOrganizationManager(
		actor.userId,
		input.organizationId,
	);
	const client = await pool.connect();
	let transaction = false;
	try {
		if (request.signal.aborted) {
			return denied();
		}
		await client.query("BEGIN");
		transaction = true;
		await client.query("SET LOCAL statement_timeout='5s'");
		await client.query("SET LOCAL lock_timeout='5s'");
		await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [
			`sandbox-policy:${input.projectId}`,
		]);
		const policyLock = await client.query(
			"SELECT project_id,revision,provenance FROM sandbox_project_policy WHERE organization_id=$1 AND project_id=$2 FOR UPDATE",
			[input.organizationId, input.projectId],
		);
		const memberLock = await client.query(
			"SELECT id FROM user_organization WHERE id=$1 AND user_id=$2 AND organization_id=$3 AND role IN ('owner','admin') FOR UPDATE",
			[membership.id, actor.userId, input.organizationId],
		);
		const session = await client.query(
			"SELECT id FROM session WHERE id=$1 AND user_id=$2 AND expires_at > (clock_timestamp() AT TIME ZONE 'UTC') FOR SHARE",
			[actor.sessionId, actor.userId],
		);
		if (
			policyLock.rowCount !== 1 ||
			memberLock.rowCount !== 1 ||
			session.rowCount !== 1
		) {
			return denied();
		}
		// Revocation needs current human authority and the stored CAS pins, not a healthy deployment/provider.
		if (revoke) {
			const policy = policyLock.rows[0]!;
			const previous = resourceOwnerGrantSchema.parse(
				policy.provenance?.executionResourceOwnerGrant,
			);
			if (
				policy.revision !== input.expectedPolicyRevision ||
				previous.revision !== input.expectedGrantRevision ||
				previous.organizationId !== input.organizationId ||
				previous.projectId !== input.projectId ||
				request.signal.aborted
			) {
				return denied();
			}
			if (previous.status === "revoked") {
				await client.query("COMMIT");
				transaction = false;
				return previous;
			}
			const revoked = resourceOwnerGrantSchema.parse({
				...previous,
				status: "revoked",
				revision: previous.revision + 1,
				policyRevision: policy.revision + 1,
			});
			const result = await client.query(
				"UPDATE sandbox_project_policy SET provenance=jsonb_set(COALESCE(provenance,'{}'::jsonb),'{executionResourceOwnerGrant}',$1::jsonb,true),revision=revision+1,updated_at=(clock_timestamp() AT TIME ZONE 'UTC') WHERE organization_id=$2 AND project_id=$3 AND revision=$4 RETURNING revision",
				[
					JSON.stringify(revoked),
					input.organizationId,
					input.projectId,
					input.expectedPolicyRevision,
				],
			);
			if (
				result.rowCount !== 1 ||
				result.rows[0]!.revision !== revoked.policyRevision ||
				request.signal.aborted
			) {
				return denied();
			}
			await client.query("COMMIT");
			transaction = false;
			return revoked;
		}
		const facts = await readResourceOwnerDatabaseSnapshot(
			client,
			input,
			membership.id,
		);
		if (
			!facts ||
			facts.policy.revision !== input.expectedPolicyRevision ||
			facts.membership?.userId !== actor.userId
		) {
			return denied();
		}
		const stored = facts.policy.provenance?.executionResourceOwnerGrant;
		const old =
			stored === undefined ? null : resourceOwnerGrantSchema.parse(stored);
		if (
			(old?.revision ?? null) !== input.expectedGrantRevision ||
			(old &&
				(old.organizationId !== input.organizationId ||
					old.projectId !== input.projectId))
		) {
			return denied();
		}
		const grant = resourceOwnerGrantSchema.parse({
			version: 1,
			grantId: old?.grantId ?? randomUUID(),
			revision: (old?.revision ?? 0) + 1,
			status: "active",
			organizationId: facts.organizationId,
			projectId: facts.projectId,
			policyRevision: facts.policy.revision + 1,
			approvedBy: facts.membership,
			backend: (input as z.infer<typeof selection>).backend,
			native: {
				provider: "boat",
				...(input as z.infer<typeof selection>).native,
				templateName: facts.policy.templateName,
				templateSnapshotId: facts.policy.templateSnapshotId,
			},
			resources: {
				databaseBindings: facts.resources.databaseBindings.map(
					({ ownerOrganizationId: _owner, ...binding }) => binding,
				),
				cacheBindings: facts.resources.cacheBindings.map(
					({ ownerOrganizationId: _owner, ...binding }) => binding,
				),
				cronBindings: facts.resources.cronBindings,
			},
		});
		resourceOwnerProjectionFromFacts(
			{ ...facts, policy: { ...facts.policy, revision: grant.policyRevision } },
			grant,
		);
		if (request.signal.aborted) {
			return denied();
		}
		const changed = await client.query(
			"UPDATE sandbox_project_policy SET provenance=jsonb_set(COALESCE(provenance,'{}'::jsonb),'{executionResourceOwnerGrant}',$1::jsonb,true),revision=revision+1,updated_at=(clock_timestamp() AT TIME ZONE 'UTC') WHERE organization_id=$2 AND project_id=$3 AND revision=$4 RETURNING revision",
			[
				JSON.stringify(grant),
				input.organizationId,
				input.projectId,
				input.expectedPolicyRevision,
			],
		);
		if (
			changed.rowCount !== 1 ||
			changed.rows[0]!.revision !== grant.policyRevision ||
			request.signal.aborted
		) {
			return denied();
		}
		await client.query("COMMIT");
		transaction = false;
		return grant;
	} finally {
		if (transaction) {
			await client.query("ROLLBACK").catch(() => undefined);
		}
		client.release();
	}
}
/** Explicit org-manager approval only. No HTTP route is mounted by this module. */
export async function approveResourceOwnerGrant(
	request: Request,
	input: unknown,
): Promise<ResourceOwnerGrant> {
	try {
		return await writeGrant(request, input, false);
	} catch {
		return denied();
	}
}
/** Revocation records a CAS tombstone; it is not a VM stop or erasure receipt. */
export async function revokeResourceOwnerGrant(
	request: Request,
	input: unknown,
): Promise<ResourceOwnerGrant> {
	try {
		return await writeGrant(request, input, true);
	} catch {
		return denied();
	}
}
