import { performance } from "node:perf_hooks";

import { z } from "zod";

import { assertOrganizationManager } from "@/middleware/organization-role.js";

import { db, pool, ProjectStatus } from "@meetploy/db";
import { readResourceOwnerDatabaseSnapshot } from "@meetploy/db/resource-owner-scope";
import {
	executionCanonicalHash,
	trustedExecutionIssuerSchema,
} from "@meetploy/sandbox-core";
import { requestSignerPublicContextSchema } from "@meetploy/sandbox-core/request-signer-bindings";
import {
	resourceOwnerCertificationSchema,
	resourceOwnerPinMetadataSchema,
	resourceOwnerProjectionFromFacts,
} from "@meetploy/sandbox-core/resource-owner";

import {
	descriptorSchema,
	operateEnrollment,
} from "./execution-operator-kernel.mjs";
import { requestResourceOwnerControl } from "./execution-resource-owner-control.js";
import { authenticatedResourceOwnerSession } from "./execution-resource-owner-grants.js";
import { readExecutionSourceIdentity } from "./execution-source-identity.js";

import type {
	RootLiveReaders,
	PgClient,
} from "./execution-operator-kernel.mjs";

const hash = z.string().regex(/^[a-f0-9]{64}$/),
	revision = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
export const executionOperatorSelectionSchema = z
	.object({
		mode: z.enum(["preview", "apply"]).default("preview"),
		confirmation: z.string().optional(),
		expectedPolicyRevision: revision,
		expectedGrantRevision: revision,
		expectedSourceHead: hash.nullable(),
		descriptorHash: hash.nullable(),
		issuer: trustedExecutionIssuerSchema,
		registration: z
			.object({
				provider: z.literal("boat"),
				image: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_./:@+-]{0,511}$/),
				platformControllerSha256: hash,
			})
			.strict()
			.optional(),
	})
	.strict();
export type ExecutionOperatorSelection = z.infer<
	typeof executionOperatorSelectionSchema
>;
const FAILURE = "EXECUTION_OPERATOR_DENIED";
function deny(): never {
	throw Error(FAILURE);
}

/** Authenticated project administration only; no request-supplied readers, source URL, credentials or SQL connection. */
export async function runExecutionOperator(
	request: Request,
	operation: "enroll" | "pin-registration",
	projectId: string,
	raw: unknown,
) {
	const input = executionOperatorSelectionSchema.parse(raw);
	if (operation !== "enroll" && operation !== "pin-registration") {
		deny();
	}
	if (
		input.mode === "apply" &&
		(input.confirmation !== projectId ||
			!input.expectedSourceHead ||
			!input.descriptorHash)
	) {
		deny();
	}
	const actor = await authenticatedResourceOwnerSession(request);
	const project = await db.query.project.findFirst({
		where: { id: projectId, status: { ne: ProjectStatus.DELETED } },
		columns: { id: true, organizationId: true },
	});
	if (!project) {
		deny();
	}
	const member = await assertOrganizationManager(
		actor.userId,
		project.organizationId,
	);
	if (
		input.issuer.projectId !== projectId ||
		input.issuer.organizationId !== project.organizationId
	) {
		deny();
	}
	const descriptor = descriptorSchema.parse({
		operation,
		issuer: input.issuer,
		...(input.registration ? { registration: input.registration } : {}),
	});
	const descriptorHash = executionCanonicalHash(
		"local-operator-descriptor",
		descriptor,
	);
	if (
		input.descriptorHash !== null &&
		input.descriptorHash !== descriptorHash
	) {
		deny();
	}
	const scope = { organizationId: project.organizationId, projectId };
	const connection = await pool.connect();
	let transaction = false;
	let operationAnchor: { wall: number; monotonic: number } | undefined;
	const observations: { observedAt: number }[] = [];
	function observe<T extends { observedAt: number }>(value: T): T {
		observations.push({ observedAt: value.observedAt });
		return value;
	}
	function assertActualCommitFresh() {
		if (!operationAnchor) {
			deny();
		}
		const now = Date.now(),
			monotonicNow = performance.now();
		if (
			!Number.isSafeInteger(now) ||
			now < operationAnchor.wall ||
			now - operationAnchor.wall > 5000 ||
			!Number.isFinite(monotonicNow) ||
			monotonicNow < operationAnchor.monotonic ||
			monotonicNow > operationAnchor.monotonic + 5000
		) {
			deny();
		}
		for (const value of observations) {
			if (
				!Number.isSafeInteger(value.observedAt) ||
				value.observedAt < operationAnchor.wall - 1000 ||
				value.observedAt > now + 1000 ||
				now - value.observedAt > 5000
			) {
				deny();
			}
		}
	}
	try {
		if (request.signal.aborted) {
			deny();
		}
		const facts = await readResourceOwnerDatabaseSnapshot(connection, scope);
		const projection = resourceOwnerProjectionFromFacts(
			facts,
			facts?.policy?.provenance?.executionResourceOwnerGrant,
		);
		if (
			projection.policy.revision !== input.expectedPolicyRevision ||
			projection.grantRevision !== input.expectedGrantRevision
		) {
			deny();
		}
		const sourceScope = projection.scope,
			sourceOrigin = projection.backendOrigin;
		const memberStamp = member.updatedAt.toISOString();
		async function authorized() {
			if (request.signal.aborted) {
				deny();
			}
			const suffix = transaction && input.mode === "apply" ? " FOR SHARE" : "";
			const session = (
				await connection.query(
					"SELECT id,user_id,(expires_at > (clock_timestamp() AT TIME ZONE 'UTC')) AS valid FROM \"session\" WHERE id=$1" +
						suffix,
					[actor.sessionId],
				)
			).rows[0];
			const membership = (
				await connection.query(
					'SELECT id,user_id,organization_id,role,to_char(updated_at,\'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"\') AS stamp FROM user_organization WHERE id=$1' +
						suffix,
					[member.id],
				)
			).rows[0];
			if (
				!session ||
				session.user_id !== actor.userId ||
				session.valid !== true ||
				!membership ||
				membership.user_id !== actor.userId ||
				membership.organization_id !== scope.organizationId ||
				!(membership.role === "owner" || membership.role === "admin") ||
				membership.stamp !== memberStamp
			) {
				deny();
			}
		}
		const client: PgClient = {
			query: async (sql, values) => {
				const text = typeof sql === "string" ? sql : sql.text;
				if (text === "COMMIT") {
					await authorized();
					assertActualCommitFresh();
				}
				const result =
					typeof sql === "string"
						? await connection.query(sql, values)
						: await connection.query(sql);
				if (text.startsWith("BEGIN")) {
					transaction = true;
				}
				if (text === "COMMIT" || text === "ROLLBACK") {
					transaction = false;
				}
				return result;
			},
		};
		const root: RootLiveReaders = {
			assertRootCurrentScope: async (selected) => {
				await authorized();
				if (
					selected.organizationId !== sourceScope.organizationId ||
					selected.projectId !== sourceScope.projectId ||
					selected.issuerId !== sourceScope.issuerId ||
					selected.trustedBackendOwnerId !==
						sourceScope.trustedBackendOwnerId ||
					selected.backendPrincipalId !== sourceScope.backendPrincipalId ||
					selected.backendDeploymentId !== sourceScope.backendDeploymentId ||
					selected.operation !== operation ||
					selected.descriptorHash !== descriptorHash
				) {
					deny();
				}
			},
			readResourceOwnerCertification: async () => {
				const result = z
					.object({ certificate: resourceOwnerCertificationSchema })
					.strict()
					.parse(await requestResourceOwnerControl(scope, "certification"));
				if (
					result.certificate.policyRevision !== input.expectedPolicyRevision ||
					result.certificate.grantRevision !== input.expectedGrantRevision ||
					result.certificate.grantId !== projection.grantId
				) {
					deny();
				}
				return observe(result.certificate);
			},
			readSourceContext: async () => {
				const identity = observe(
					await readExecutionSourceIdentity(sourceScope, sourceOrigin),
				);
				if (
					input.expectedSourceHead !== null &&
					identity.currentHead !== input.expectedSourceHead
				) {
					deny();
				}
				const { keyId, keyRevision, publicKeySha256 } =
					identity.configuredBackendSigner;
				return {
					observedAt: identity.observedAt,
					currentHead: identity.currentHead,
					policyRevision: identity.policyRevision,
					scope: identity.scope,
					backendOrigin: identity.canonicalBackendOrigin,
					issuerRevision: identity.issuerRevision,
					keyRevision: identity.keyRevision,
					delegationHash: identity.delegationHash,
					status: identity.status,
					keys: identity.keys,
					configuredBackendSigner: { keyId, keyRevision, publicKeySha256 },
				};
			},
			readKeystorePublicContext: async () => {
				const result = z
					.object({
						executionAuthorized: z.literal(false),
						requestSigner: requestSignerPublicContextSchema,
						native: z.unknown().nullable(),
					})
					.strict()
					.parse(await requestResourceOwnerControl(scope, "inspect"));
				return observe(result.requestSigner);
			},
			readNativeSnapshot: async () => {
				const { pinMetadata } = z
					.object({ pinMetadata: resourceOwnerPinMetadataSchema })
					.strict()
					.parse(await requestResourceOwnerControl(scope, "pin-metadata"));
				observe(pinMetadata);
				if (
					pinMetadata.organizationId !== scope.organizationId ||
					pinMetadata.projectId !== scope.projectId ||
					pinMetadata.backendDeploymentId !== sourceScope.backendDeploymentId ||
					pinMetadata.grantId !== projection.grantId ||
					pinMetadata.grantRevision !== input.expectedGrantRevision ||
					pinMetadata.policyRevision !== input.expectedPolicyRevision
				) {
					deny();
				}
				return {
					observedAt: pinMetadata.observedAt,
					provider: "boat",
					status: "ready",
					organizationId: pinMetadata.organizationId,
					projectId: pinMetadata.projectId,
					templateName: pinMetadata.templateName,
					templateSnapshotId: pinMetadata.templateSnapshotId,
					platformControllerSha256: pinMetadata.platformControllerSha256,
				};
			},
		};
		operationAnchor = { wall: Date.now(), monotonic: performance.now() };
		const result = await operateEnrollment({
			client,
			descriptor,
			root,
			mode: input.mode,
		});
		return {
			...result,
			expectedPolicyRevision: projection.policy.revision,
			expectedGrantRevision: projection.grantRevision,
		};
	} catch {
		if (transaction) {
			await connection.query("ROLLBACK").catch(() => {});
		}
		throw Error(FAILURE);
	} finally {
		connection.release();
	}
}
