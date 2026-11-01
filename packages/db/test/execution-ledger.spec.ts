import { randomUUID, generateKeyPairSync } from "node:crypto";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { db, pool, tables } from "../src/index.js";

const enabled = process.env.PLOY_EXECUTION_LEDGER_PG_TEST === "1";
const prefix = `execution-ledger-${randomUUID()}`;
const org = `${prefix}-org`;
const project = `${prefix}-project`;
const otherProject = `${prefix}-other`;
const issuer = `${prefix}-issuer`;
const allocation = `${prefix}-allocation`;
const publicKey = generateKeyPairSync("ed25519")
	.publicKey.export({ type: "spki", format: "pem" })
	.toString();

function assertOwnedDatabase() {
	const url = new URL(process.env.DATABASE_URL ?? "");
	if (
		!["postgres:", "postgresql:"].includes(url.protocol) ||
		!["127.0.0.1", "localhost"].includes(url.hostname) ||
		!/^[/]ploytest(?:_[a-z0-9_]+)?$/.test(url.pathname) ||
		url.search ||
		url.hash
	) {
		throw new Error("Explicit isolated loopback ploytest fixture required");
	}
}
async function insertAllocation(
	id: string,
	projectId = project,
	issuerId = issuer,
	logical = id,
) {
	await pool.query(
		`INSERT INTO execution_allocation
		(id,issuer_id,organization_id,project_id,trusted_backend_owner_id,task_owner_id,tenant_id,task_id,logical_sandbox_id,
		 issuer_revision_at_admission,issuer_key_revision_at_admission,parent_content_hash,parent_content_revision,binding,original_execution_expires_at,cas_revision,status)
		VALUES($1,$2,$3,$4,'operator','resource-owner','tenant','task',$5,1,1,$6,1,'{}',now()+interval '5 minutes',1,'open')`,
		[id, issuerId, org, projectId, logical, "a".repeat(64)],
	);
}
async function insertAttempt(
	id: string,
	patch: {
		epoch?: number;
		physical?: string;
		boot?: string;
		active?: boolean;
		handle?: string | null;
		allocationId?: string;
	} = {},
) {
	const sandboxId = `${id}-sandbox`;
	await db.insert(tables.sandbox).values({
		id: sandboxId,
		organizationId: org,
		projectId: project,
		externalId: `${id}-physical-row`,
		volumeName: `${id}-volume`,
		image: "synthetic-metadata-only",
	});
	await pool.query(
		`INSERT INTO execution_attempt
		(id,allocation_id,organization_id,project_id,sandbox_id,physical_sandbox_id,epoch,boot_id,assigned_scope_hash,request_hash,
		 idempotency_key,provider,provider_handle,active,cas_revision,status,binding,journal)
		VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$9,$1,'fixture',$10,$11,1,'reserved','{}','{}')`,
		[
			id,
			patch.allocationId ?? allocation,
			org,
			project,
			sandboxId,
			patch.physical ?? `${id}-physical`,
			patch.epoch ?? 1,
			patch.boot ?? `${id}-boot`,
			"a".repeat(64),
			patch.handle ?? null,
			patch.active ?? true,
		],
	);
}
async function prepare() {
	assertOwnedDatabase();
	const ready = await pool.query(
		"SELECT to_regclass('public.trusted_backend_issuer') IS NOT NULL AND to_regclass('public.execution_allocation') IS NOT NULL AND to_regclass('public.execution_attempt') IS NOT NULL AS ready",
	);
	if (!ready.rows[0].ready) {
		throw new Error("Execution ledger migration missing from owned fixture");
	}
	prepared = true;
	await db
		.insert(tables.organization)
		.values({ id: org, name: "Execution metadata synthetic fixture" });
	await db.insert(tables.project).values([
		{
			id: project,
			organizationId: org,
			name: "Execution metadata fixture",
			deploymentUrl: `${prefix}.example.test`,
		},
		{
			id: otherProject,
			organizationId: org,
			name: "Other fixture",
			deploymentUrl: `${prefix}-other.example.test`,
		},
	]);
	await db.insert(tables.trustedBackendIssuer).values({
		id: issuer,
		organizationId: org,
		projectId: project,
		trustedBackendOwnerId: "operator",
		backendPrincipalId: "backend",
		backendDeploymentId: "deployment",
		issuerRevision: 1,
		keyRevision: 1,
		publicKey,
		certifiedResourceOwnerScopeHash: "a".repeat(64),
		status: "active",
		publicMetadata: {},
	});
	await insertAllocation(allocation);
}
async function cleanup() {
	if (!prepared) {
		return;
	}
	await pool.query("DELETE FROM execution_attempt WHERE organization_id=$1", [
		org,
	]);
	await pool.query(
		"DELETE FROM execution_allocation WHERE organization_id=$1",
		[org],
	);
	await pool.query(
		"DELETE FROM trusted_backend_issuer WHERE organization_id=$1",
		[org],
	);
	await pool.query("DELETE FROM sandbox WHERE organization_id=$1", [org]);
	await pool.query("DELETE FROM project WHERE organization_id=$1", [org]);
	await pool.query("DELETE FROM organization WHERE id=$1", [org]);
}
function tests() {
	beforeAll(prepare);
	afterAll(cleanup);
	it("has all three actual additive tables", async () => {
		const result = await pool.query(
			"SELECT to_regclass('execution_attempt') IS NOT NULL AS present",
		);
		expect(result.rows[0].present).toBe(true);
	});
	it("rejects an allocation linked to another project's issuer", async () => {
		await expect(
			insertAllocation(`${prefix}-cross`, otherProject),
		).rejects.toMatchObject({ code: "23503" });
	});
	it("does not cascade away live execution evidence on issuer/project deletion", async () => {
		await expect(
			pool.query("DELETE FROM trusted_backend_issuer WHERE id=$1", [issuer]),
		).rejects.toMatchObject({ code: "23503" });
		await expect(
			pool.query("DELETE FROM project WHERE id=$1", [project]),
		).rejects.toMatchObject({ code: "23503" });
	});
	it("rejects logical allocation re-registration under a new identifier", async () => {
		await expect(
			insertAllocation(`${prefix}-duplicate`, project, issuer, allocation),
		).rejects.toMatchObject({ code: "23505" });
	});
	it("serializes one active physical attempt and keeps uncertain actor holds", async () => {
		await insertAttempt(`${prefix}-first`);
		await expect(
			insertAttempt(`${prefix}-racer`, { epoch: 2 }),
		).rejects.toMatchObject({ code: "23505" });
		await pool.query(
			"UPDATE execution_attempt SET status='unknown' WHERE id=$1",
			[`${prefix}-first`],
		);
		await expect(
			insertAttempt(`${prefix}-unknown-racer`, { epoch: 2 }),
		).rejects.toMatchObject({ code: "23505" });
	});
	it("rejects epoch reuse even after a completed attempt is inactive", async () => {
		await pool.query(
			"UPDATE execution_attempt SET status='erased',active=false WHERE id=$1",
			[`${prefix}-first`],
		);
		await expect(
			insertAttempt(`${prefix}-epoch-reuse`, { active: false }),
		).rejects.toMatchObject({ code: "23505" });
	});
	it("rejects unsafe counters and arbitrary metadata scalar payloads", async () => {
		await expect(
			pool.query("UPDATE execution_allocation SET cas_revision=0 WHERE id=$1", [
				allocation,
			]),
		).rejects.toMatchObject({ code: "23514" });
		await expect(
			pool.query(
				"UPDATE trusted_backend_issuer SET issuer_revision=9007199254740992 WHERE id=$1",
				[issuer],
			),
		).rejects.toMatchObject({ code: "23514" });
		await expect(
			pool.query("UPDATE execution_allocation SET binding='[]' WHERE id=$1", [
				allocation,
			]),
		).rejects.toMatchObject({ code: "23514" });
	});
}
describe.skipIf(!enabled)(
	"actual owned PostgreSQL profile-free metadata constraints (NOT authority/enrollment)",
	tests,
);
let prepared = false;
