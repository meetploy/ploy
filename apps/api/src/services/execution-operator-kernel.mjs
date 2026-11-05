import { createHash, createPublicKey } from "node:crypto";
import { z } from "zod";
import {
	trustedExecutionIssuerSchema,
	executionAuthorityKeySchema,
	executionSignedBytes,
	executionCanonicalHash,
} from "@meetploy/sandbox-core";
import {
	resourceOwnerCertificationSchema,
	resourceOwnerProjectionFromFacts,
} from "@meetploy/sandbox-core/resource-owner";
import { readResourceOwnerDatabaseSnapshot } from "@meetploy/db/resource-owner-scope";
import { requestSignerPublicContextSchema } from "@meetploy/sandbox-core/request-signer-bindings";
import { performance } from "node:perf_hooks";

const id = z.string().regex(/^[A-Za-z0-9_.:-]{1,200}$/),
	hash = z.string().regex(/^[a-f0-9]{64}$/);
const pinSchema = z
	.object({
		provider: z.literal("boat"),
		image: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_./:@+-]{0,511}$/),
		platformControllerSha256: hash,
	})
	.strict();
export const descriptorSchema = z
	.object({
		operation: z.enum(["enroll", "pin-registration"]),
		issuer: trustedExecutionIssuerSchema,
		registration: pinSchema.optional(),
	})
	.strict()
	.superRefine((value, c) => {
		if (
			value.issuer.status !== "active" ||
			(value.operation === "pin-registration") !== !!value.registration
		)
			c.addIssue({ code: "custom", message: "OPERATOR_DESCRIPTOR_INVALID" });
	});
function deny() {
	throw Error("OPERATOR_ENROLLMENT_DENIED");
}
function canonical(value) {
	return executionSignedBytes(value).toString("utf8");
}
function same(a, b) {
	return canonical(a) === canonical(b);
}
export function publicKeySha256(pem) {
	try {
		const key = createPublicKey(pem);
		if (key.asymmetricKeyType !== "ed25519") deny();
		return createHash("sha256")
			.update(key.export({ type: "spki", format: "der" }))
			.digest("hex");
	} catch {
		deny();
	}
}
const keyProjection = executionAuthorityKeySchema
	.omit({ publicKey: true })
	.extend({ publicKeySha256: hash })
	.strict();
const sourceSchema = z
	.object({
		observedAt: z.number().int(),
		currentHead: hash,
		policyRevision: z.number().int().positive(),
		scope: z
			.object({
				organizationId: id,
				projectId: id,
				issuerId: id,
				trustedBackendOwnerId: id,
				backendPrincipalId: id,
				backendDeploymentId: id,
			})
			.strict(),
		backendOrigin: z.string(),
		issuerRevision: z.number().int().positive(),
		keyRevision: z.number().int().positive(),
		delegationHash: hash,
		status: z.literal("active"),
		keys: z.array(keyProjection).min(1).max(64),
		configuredBackendSigner: z
			.object({
				keyId: id,
				keyRevision: z.number().int().positive(),
				publicKeySha256: hash,
			})
			.strict(),
	})
	.strict();
const keyStoreSchema = requestSignerPublicContextSchema;
const snapshotSchema = z
	.object({
		observedAt: z.number().int(),
		provider: z.literal("boat"),
		status: z.literal("ready"),
		organizationId: id,
		projectId: id,
		templateName: id,
		templateSnapshotId: id,
		platformControllerSha256: hash,
	})
	.strict();
function withoutObserved(value) {
	const { observedAt, ...rest } = value;
	return rest;
}
function fresh(value, entered) {
	const now = Date.now();
	if (
		!Number.isSafeInteger(value.observedAt) ||
		value.observedAt < entered - 1000 ||
		value.observedAt > now + 1000 ||
		now - value.observedAt > 5000
	)
		deny();
}
function scope(issuer) {
	return {
		organizationId: issuer.organizationId,
		projectId: issuer.projectId,
		issuerId: issuer.id,
		trustedBackendOwnerId: issuer.trustedBackendOwnerId,
		backendPrincipalId: issuer.backendPrincipalId,
		backendDeploymentId: issuer.backendDeploymentId,
		certifiedResourceOwnerScopeHash: issuer.certifiedResourceOwnerScopeHash,
	};
}
function projectedKeys(issuer) {
	return issuer.publicMetadata.keys
		.map(({ publicKey, ...key }) => ({
			...key,
			publicKeySha256: publicKeySha256(publicKey),
		}))
		.sort(
			(a, b) => a.role.localeCompare(b.role) || a.keyId.localeCompare(b.keyId),
		);
}
async function liveContext(descriptor, root, entered) {
	const issuer = descriptor.issuer,
		selected = scope(issuer);
	if (
		typeof root?.assertRootCurrentScope !== "function" ||
		typeof root?.readSourceContext !== "function" ||
		typeof root?.readKeystorePublicContext !== "function" ||
		typeof root?.readResourceOwnerCertification !== "function"
	)
		deny();
	if (
		(await root.assertRootCurrentScope({
			...selected,
			operation: descriptor.operation,
			descriptorHash: executionCanonicalHash(
				"local-operator-descriptor",
				descriptor,
			),
		})) !== undefined
	)
		deny();
	const certification = resourceOwnerCertificationSchema.parse(
		await root.readResourceOwnerCertification(selected),
	);
	fresh(certification, entered);
	if (
		!same(certification.scope, selected) ||
		certification.backendOrigin !== issuer.publicMetadata.backendOrigin ||
		certification.backendPublicKeySha256 !== publicKeySha256(issuer.publicKey)
	)
		deny();
	const source = sourceSchema.parse(await root.readSourceContext(selected));
	fresh(source, entered);
	const { certifiedResourceOwnerScopeHash, ...sourceScope } = selected;
	if (
		!same(source.scope, sourceScope) ||
		source.backendOrigin !== issuer.publicMetadata.backendOrigin ||
		source.issuerRevision !== issuer.issuerRevision ||
		source.keyRevision !== issuer.keyRevision ||
		source.delegationHash !== issuer.publicMetadata.delegationHash
	)
		deny();
	if (
		!same(
			[...source.keys].sort(
				(a, b) =>
					a.role.localeCompare(b.role) || a.keyId.localeCompare(b.keyId),
			),
			projectedKeys(issuer),
		)
	)
		deny();
	const backend = source.keys.filter(
		(k) =>
			k.role === "backend-response" &&
			k.issuerId === issuer.id &&
			k.issuerRevision === issuer.issuerRevision &&
			k.keyRevision === issuer.keyRevision &&
			k.publicKeySha256 === publicKeySha256(issuer.publicKey) &&
			k.status === "active",
	);
	if (
		backend.length !== 1 ||
		backend[0].keyId !== source.configuredBackendSigner.keyId ||
		backend[0].keyRevision !== source.configuredBackendSigner.keyRevision ||
		backend[0].publicKeySha256 !==
			source.configuredBackendSigner.publicKeySha256
	)
		deny();
	if (
		certification.projection.backendSigner.keyId !==
			source.configuredBackendSigner.keyId ||
		certification.projection.backendSigner.keyRevision !==
			source.configuredBackendSigner.keyRevision
	)
		deny();
	const keyStore = keyStoreSchema.parse(
		await root.readKeystorePublicContext(selected),
	);
	fresh(keyStore, entered);
	const { issuerId, ...signerScope } = sourceScope;
	if (!same(keyStore.scope, signerScope)) deny();
	if (
		keyStore.requestPrivateKeyRef !==
			issuer.publicMetadata.requestPrivateKeyRef ||
		keyStore.key.role !== "platform-request" ||
		keyStore.key.keyId !== issuer.publicMetadata.requestKeyId ||
		keyStore.key.status !== "active" ||
		!source.keys.some((k) => same(k, keyStore.key))
	)
		deny();
	let snapshot;
	if (descriptor.operation === "pin-registration") {
		if (typeof root.readNativeSnapshot !== "function") deny();
		snapshot = snapshotSchema.parse(await root.readNativeSnapshot(selected));
		fresh(snapshot, entered);
		if (
			snapshot.organizationId !== issuer.organizationId ||
			snapshot.projectId !== issuer.projectId ||
			snapshot.platformControllerSha256 !==
				descriptor.registration.platformControllerSha256 ||
			snapshot.templateName !== certification.projection.policy.templateName ||
			snapshot.templateSnapshotId !==
				certification.projection.policy.templateSnapshotId
		)
			deny();
	}
	return { source, keyStore, certification, ...(snapshot ? { snapshot } : {}) };
}
function record(row) {
	return trustedExecutionIssuerSchema.parse({
		id: row.id,
		organizationId: row.organization_id,
		projectId: row.project_id,
		trustedBackendOwnerId: row.trusted_backend_owner_id,
		backendPrincipalId: row.backend_principal_id,
		backendDeploymentId: row.backend_deployment_id,
		issuerRevision: Number(row.issuer_revision),
		keyRevision: Number(row.key_revision),
		publicKey: row.public_key,
		certifiedResourceOwnerScopeHash: row.certified_resource_owner_scope_hash,
		status: row.status,
		publicMetadata: row.public_metadata,
	});
}
function validatePolicy(policy, snapshot, registration) {
	if (
		!policy ||
		policy.organization_id !== snapshot.organizationId ||
		policy.provider !== "boat" ||
		policy.source_kind !== "boat-setup" ||
		policy.image !== null ||
		policy.disabled_at ||
		policy.template_name !== snapshot.templateName ||
		policy.template_snapshot_id !== snapshot.templateSnapshotId
	)
		deny();
}
/** Maintainer-only LOCAL library. Root owns all production execution and actual live readers. */
async function operateEnrollmentChecked({
	client,
	descriptor: input,
	root,
	mode = "preview",
}) {
	if (mode !== "preview" && mode !== "apply") deny();
	if (!client || typeof client.query !== "function") deny();
	canonical(input);
	const descriptor = descriptorSchema.parse(input),
		issuer = descriptor.issuer,
		entered = Date.now(),
		monotonicStarted = performance.now();
	const first = await liveContext(descriptor, root, entered);
	await client.query(
		mode === "preview"
			? "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY"
			: "BEGIN ISOLATION LEVEL SERIALIZABLE",
	);
	let open = true;
	try {
		await client.query("SET LOCAL statement_timeout='3000ms'");
		await client.query("SET LOCAL lock_timeout='3000ms'");
		if (mode === "apply")
			await client.query(
				"SELECT pg_advisory_xact_lock(hashtextextended($1,0))",
				[
					"LOCAL-ROOT-ENROLL:" +
						issuer.organizationId +
						":" +
						issuer.projectId +
						":" +
						issuer.id,
				],
			);
		const suffix = mode === "apply" ? " FOR UPDATE" : "";
		const project = (
			await client.query(
				"SELECT id,organization_id FROM project WHERE id=$1" + suffix,
				[issuer.projectId],
			)
		).rows[0];
		if (!project || project.organization_id !== issuer.organizationId) deny();
		await certifiedDatabaseState(
			client,
			issuer,
			first.certification,
			mode === "apply",
		);
		const rows = (
			await client.query(
				"SELECT * FROM trusted_backend_issuer WHERE id=$1" + suffix,
				[issuer.id],
			)
		).rows;
		if (rows.length > 1) deny();
		const existing = rows[0];
		if (existing && !same(record(existing), issuer)) deny();
		let policy, policyBefore;
		if (descriptor.operation === "pin-registration") {
			if (!existing) deny();
			policy = (
				await client.query(
					"SELECT * FROM sandbox_project_policy WHERE project_id=$1" + suffix,
					[issuer.projectId],
				)
			).rows[0];
			validatePolicy(policy, first.snapshot, descriptor.registration);
			if (Number(policy.revision) !== first.certification.policyRevision)
				deny();
			policyBefore = policy.provenance ?? {};
			canonical(policyBefore);
			if (
				Object.hasOwn(policyBefore, "executionRegistration") &&
				!same(policyBefore.executionRegistration, descriptor.registration)
			)
				deny();
		}
		const latest = await liveContext(descriptor, root, entered);
		if (
			!same(
				withoutObserved(first.certification),
				withoutObserved(latest.certification),
			) ||
			!same(withoutObserved(first.source), withoutObserved(latest.source)) ||
			!same(
				withoutObserved(first.keyStore),
				withoutObserved(latest.keyStore),
			) ||
			(first.snapshot &&
				!same(
					withoutObserved(first.snapshot),
					withoutObserved(latest.snapshot),
				))
		)
			deny();
		await certifiedDatabaseState(client, issuer, latest.certification);
		assertCommitFresh([first, latest], entered, monotonicStarted);
		let changed = false;
		if (mode === "apply" && descriptor.operation === "enroll" && !existing) {
			const inserted = await client.query(
				"INSERT INTO trusted_backend_issuer(id,organization_id,project_id,trusted_backend_owner_id,backend_principal_id,backend_deployment_id,issuer_revision,key_revision,public_key,certified_resource_owner_scope_hash,status,public_metadata) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb) ON CONFLICT(id) DO NOTHING RETURNING id",
				[
					issuer.id,
					issuer.organizationId,
					issuer.projectId,
					issuer.trustedBackendOwnerId,
					issuer.backendPrincipalId,
					issuer.backendDeploymentId,
					issuer.issuerRevision,
					issuer.keyRevision,
					issuer.publicKey,
					issuer.certifiedResourceOwnerScopeHash,
					issuer.status,
					JSON.stringify(issuer.publicMetadata),
				],
			);
			if (inserted.rowCount !== 1) deny();
			changed = true;
		}
		if (
			mode === "apply" &&
			descriptor.operation === "pin-registration" &&
			!Object.hasOwn(policyBefore, "executionRegistration")
		) {
			const updated = await client.query(
				"UPDATE sandbox_project_policy SET provenance=jsonb_set(COALESCE(provenance,'{}'::jsonb),'{executionRegistration}',$1::jsonb,true),updated_at=clock_timestamp() WHERE project_id=$2 AND organization_id=$3 AND revision=$4 AND provider='boat' AND source_kind='boat-setup' AND image IS NULL AND template_name=$5 AND template_snapshot_id=$6 AND disabled_at IS NULL AND COALESCE(provenance,'{}'::jsonb)=$7::jsonb RETURNING provenance",
				[
					JSON.stringify(descriptor.registration),
					issuer.projectId,
					issuer.organizationId,
					policy.revision,
					policy.template_name,
					policy.template_snapshot_id,
					JSON.stringify(policyBefore),
				],
			);
			if (
				updated.rowCount !== 1 ||
				!same(updated.rows[0].provenance, {
					...policyBefore,
					executionRegistration: descriptor.registration,
				})
			)
				deny();
			changed = true;
		}
		assertCommitFresh([first, latest], entered, monotonicStarted);
		await client.query(mode === "apply" ? "COMMIT" : "ROLLBACK");
		open = false;
		return {
			operation: descriptor.operation,
			mode,
			changed,
			existingExact: !!existing,
			organizationId: issuer.organizationId,
			projectId: issuer.projectId,
			issuerId: issuer.id,
			sourceHead: first.source.currentHead,
			descriptorHash: executionCanonicalHash(
				"local-operator-descriptor",
				descriptor,
			),
		};
	} catch {
		if (open) await client.query("ROLLBACK");
		throw Error("OPERATOR_ENROLLMENT_DENIED");
	}
}
export async function operateEnrollment(options) {
	try {
		return await operateEnrollmentChecked(options);
	} catch {
		throw Error("OPERATOR_ENROLLMENT_DENIED");
	}
}
async function certifiedDatabaseState(
	client,
	issuer,
	certification,
	lock = false,
) {
	const values = [issuer.projectId, issuer.organizationId];
	if (lock) {
		await client.query("SELECT id FROM organization WHERE id=$1 FOR SHARE", [
			issuer.organizationId,
		]);
		await client.query(
			"SELECT project_id FROM sandbox_project_policy WHERE project_id=$1 AND organization_id=$2 FOR SHARE",
			values,
		);
		await client.query(
			"SELECT id FROM user_organization WHERE id=$1 AND organization_id=$2 FOR SHARE",
			[certification.projection.membership.membershipId, issuer.organizationId],
		);
		await client.query(
			"SELECT id FROM repository WHERE id=(SELECT repository_id FROM project WHERE id=$1) FOR SHARE",
			[issuer.projectId],
		);
		for (const table of [
			"deployment",
			"custom_domain",
			"project_database_binding",
			"project_cache_binding",
			"project_cron_binding",
		])
			await client.query(
				"SELECT id FROM " + table + " WHERE project_id=$1 FOR SHARE",
				[issuer.projectId],
			);
		await client.query(
			"SELECT r.id FROM database r JOIN project_database_binding b ON b.database_id=r.id WHERE b.project_id=$1 FOR SHARE OF r",
			[issuer.projectId],
		);
		await client.query(
			"SELECT r.id FROM cache r JOIN project_cache_binding b ON b.cache_id=r.id WHERE b.project_id=$1 FOR SHARE OF r",
			[issuer.projectId],
		);
	}
	const facts = await readResourceOwnerDatabaseSnapshot(client, {
		organizationId: issuer.organizationId,
		projectId: issuer.projectId,
	});
	const projection = resourceOwnerProjectionFromFacts(
		facts,
		facts?.policy?.provenance?.executionResourceOwnerGrant,
	);
	if (!same(projection, certification.projection)) deny();
}
function assertCommitFresh(contexts, entered, monotonicStarted) {
	const now = Date.now(),
		monotonicNow = performance.now();
	if (
		!Number.isSafeInteger(now) ||
		now < entered ||
		now - entered > 5000 ||
		!Number.isFinite(monotonicNow) ||
		monotonicNow < monotonicStarted ||
		monotonicNow > monotonicStarted + 5000
	)
		deny();
	for (const context of contexts) {
		fresh(context.certification, entered);
		fresh(context.source, entered);
		fresh(context.keyStore, entered);
		if (context.snapshot) fresh(context.snapshot, entered);
	}
}
