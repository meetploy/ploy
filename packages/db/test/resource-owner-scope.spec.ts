import { drizzle } from "drizzle-orm/node-postgres";
import { Client } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { assertCurrentResourceOwnerIssuer } from "@meetploy/sandbox-core/resource-owner";
import { resourceOwnerIssuerFixture } from "@meetploy/sandbox-core/testing/resource-owner";

import { readResourceOwnerDatabaseSnapshot } from "../src/resource-owner-scope.js";

import type * as DatabaseSchema from "../src/schema.js";

let client: Client;
let tables: typeof DatabaseSchema;
let fixture: ReturnType<typeof resourceOwnerIssuerFixture>;
const saved: Record<string, string | undefined> = {};
const enabled = process.env.PLOY_RESOURCE_OWNER_PG_TEST === "1";
async function initializeOwnerScopeDatabase() {
	const raw = process.env.PLOY_RESOURCE_OWNER_TEST_DATABASE_URL;
	if (!raw) {
		throw Error("Explicit owned PostgreSQL target required");
	}
	const target = new URL(raw);
	if (
		target.hostname !== "127.0.0.1" ||
		!target.port ||
		target.port === "9" ||
		target.pathname !== "/resource_owner_aba" ||
		target.username !== "ploy_test"
	) {
		throw Error("Unexpected owned PostgreSQL target");
	}
	const pins: Record<string, string> = {
		DATABASE_URL: raw,
		REDIS_URL: "redis://127.0.0.1:9",
		CUSTOM_DOMAIN: "platform.example.invalid",
	};
	for (const family of ["EDGE_REDIS", "REDIS", "REDIS_STREAMS"]) {
		for (const [key, value] of Object.entries({
			HOST: "127.0.0.1",
			PORT: "9",
			PASSWORD: "PUBLIC-unused",
		})) {
			pins[`${family}_${key}`] = value;
		}
	}
	for (const [key, value] of Object.entries(pins)) {
		saved[key] = process.env[key];
		process.env[key] = value;
	}
	tables = await import("../src/schema.js");
	client = new Client({
		connectionString: raw,
		application_name: "resource-owner-scope-owned",
		connectionTimeoutMillis: 5000,
		query_timeout: 5000,
	});
	await client.connect();
	const actual = await client.query(
		"SELECT current_database() AS db,current_user AS actor,inet_server_port() AS port,current_setting('application_name') AS application",
	);
	expect(actual.rows[0]).toEqual({
		db: "resource_owner_aba",
		actor: "ploy_test",
		port: 5432,
		application: "resource-owner-scope-owned",
	});
	await client.query(`
 CREATE TEMP TABLE organization(id text PRIMARY KEY,status text);
 CREATE TEMP TABLE repository(id text PRIMARY KEY,default_branch text);
 CREATE TEMP TABLE project(id text PRIMARY KEY,organization_id text,status text,repository_id text,latest_deployment_id text,deployment_url text);
 CREATE TEMP TABLE deployment(id text PRIMARY KEY,project_id text,status text,branch text,created_at timestamp DEFAULT now());
 CREATE TEMP TABLE sandbox_project_policy(project_id text PRIMARY KEY,organization_id text,revision integer,provider text,source_kind text,template_name text,template_snapshot_id text,disabled_at timestamp,provenance jsonb);
 CREATE TEMP TABLE user_organization(id text PRIMARY KEY,created_at timestamp DEFAULT now(),updated_at timestamp DEFAULT now(),user_id text,organization_id text,role text);
 CREATE TEMP TABLE "database"(id text PRIMARY KEY,organization_id text);
 CREATE TEMP TABLE project_database_binding(id text PRIMARY KEY,project_id text,database_id text,binding_name text);
 CREATE TEMP TABLE cache(id text PRIMARY KEY,organization_id text);
 CREATE TEMP TABLE project_cache_binding(id text PRIMARY KEY,project_id text,cache_id text,binding_name text);
 CREATE TEMP TABLE project_cron_binding(id text PRIMARY KEY,project_id text,binding_name text);
 CREATE TEMP TABLE custom_domain(id text PRIMARY KEY,project_id text,branch text,domain text,verified boolean,redirect_to text,created_at timestamp DEFAULT now());
 CREATE TEMP TABLE trusted_backend_issuer(id text PRIMARY KEY,organization_id text,project_id text,trusted_backend_owner_id text,backend_principal_id text,backend_deployment_id text,issuer_revision bigint,key_revision bigint,public_key text,certified_resource_owner_scope_hash text,status text,public_metadata jsonb,created_at timestamp DEFAULT now(),updated_at timestamp DEFAULT now());`);
}
async function seedOwnerScopeDatabase() {
	fixture = resourceOwnerIssuerFixture();
	const { grant, issuer } = fixture;
	await client.query(
		'TRUNCATE organization,repository,project,deployment,sandbox_project_policy,user_organization,"database",project_database_binding,cache,project_cache_binding,project_cron_binding,custom_domain,trusted_backend_issuer',
	);
	await client.query("INSERT INTO organization VALUES($1,'active')", [
		grant.organizationId,
	]);
	await client.query(
		"INSERT INTO repository VALUES('PUBLIC-repository','main')",
	);
	await client.query(
		"INSERT INTO project VALUES($1,$2,'active','PUBLIC-repository',$3,'PUBLIC-project-host')",
		[grant.projectId, grant.organizationId, grant.backend.backendDeploymentId],
	);
	await client.query(
		"INSERT INTO deployment(id,project_id,status,branch) VALUES($1,$2,'success','main')",
		[grant.backend.backendDeploymentId, grant.projectId],
	);
	await client.query(
		"INSERT INTO custom_domain(id,project_id,branch,domain,verified) VALUES('PUBLIC-domain',$1,'main','backend.example.invalid',true)",
		[grant.projectId],
	);
	await client.query(
		"INSERT INTO sandbox_project_policy(project_id,organization_id,revision,provider,source_kind,template_name,template_snapshot_id,provenance) VALUES($1,$2,$3,'boat','boat-setup',$4,$5,$6::jsonb)",
		[
			grant.projectId,
			grant.organizationId,
			grant.policyRevision,
			grant.native.templateName,
			grant.native.templateSnapshotId,
			JSON.stringify(fixture.facts.policy.provenance),
		],
	);
	await client.query(
		"INSERT INTO user_organization(id,updated_at,user_id,organization_id,role) VALUES($1,$2,$3,$4,'owner')",
		[
			grant.approvedBy.membershipId,
			grant.approvedBy.membershipUpdatedAt,
			grant.approvedBy.userId,
			grant.organizationId,
		],
	);
	for (const binding of grant.resources.databaseBindings) {
		await client.query('INSERT INTO "database" VALUES($1,$2)', [
			binding.databaseId,
			grant.organizationId,
		]);
		await client.query(
			"INSERT INTO project_database_binding VALUES($1,$2,$3,$4)",
			[
				binding.bindingId,
				grant.projectId,
				binding.databaseId,
				binding.bindingName,
			],
		);
	}
	for (const binding of grant.resources.cacheBindings) {
		await client.query("INSERT INTO cache VALUES($1,$2)", [
			binding.cacheId,
			grant.organizationId,
		]);
		await client.query(
			"INSERT INTO project_cache_binding VALUES($1,$2,$3,$4)",
			[
				binding.bindingId,
				grant.projectId,
				binding.cacheId,
				binding.bindingName,
			],
		);
	}
	for (const binding of grant.resources.cronBindings) {
		await client.query("INSERT INTO project_cron_binding VALUES($1,$2,$3)", [
			binding.bindingId,
			grant.projectId,
			binding.bindingName,
		]);
	}
	await drizzle({ client }).insert(tables.trustedBackendIssuer).values(issuer);
}
async function actualCurrentOwnerCheck() {
	const snapshot = await readResourceOwnerDatabaseSnapshot(
		client,
		fixture.grant,
	);
	const [stored] = await drizzle({ client })
		.select()
		.from(tables.trustedBackendIssuer);
	const { createdAt: _created, updatedAt: _updated, ...issuer } = stored;
	assertCurrentResourceOwnerIssuer(issuer, snapshot);
	return snapshot;
}
async function closeOwnerScopeDatabase() {
	await client?.end();
	for (const [key, value] of Object.entries(saved)) {
		if (value === undefined) {
			Reflect.deleteProperty(process.env, key);
		} else {
			process.env[key] = value;
		}
	}
}
function ownerScopeDatabaseTests() {
	beforeAll(initializeOwnerScopeDatabase);
	beforeEach(seedOwnerScopeDatabase);
	afterAll(closeOwnerScopeDatabase);
	it("loads actual normalized platform ownership and the stored issuer from PostgreSQL", async () => {
		const snapshot = await actualCurrentOwnerCheck();
		expect(snapshot!.primaryHost).toBe("backend.example.invalid");
		expect(snapshot!.membership).toEqual(fixture.grant.approvedBy);
	});
	it.each([
		"membership",
		"resource-owner",
		"binding",
		"policy",
		"grant",
		"origin",
	])("denies actual post-enrollment %s mutation", async (kind) => {
		if (kind === "membership") {
			await client.query(
				"UPDATE user_organization SET updated_at=updated_at+interval '1 millisecond'",
			);
		}
		if (kind === "resource-owner") {
			await client.query("UPDATE cache SET organization_id='PUBLIC-other-org'");
		}
		if (kind === "binding") {
			await client.query(
				"UPDATE project_cron_binding SET binding_name='PUBLIC-other-binding'",
			);
		}
		if (kind === "policy") {
			await client.query(
				"UPDATE sandbox_project_policy SET revision=revision+1",
			);
		}
		if (kind === "grant") {
			await client.query(
				"UPDATE sandbox_project_policy SET provenance=jsonb_set(provenance,'{executionResourceOwnerGrant,status}','\"revoked\"'::jsonb)",
			);
		}
		if (kind === "origin") {
			await client.query("UPDATE custom_domain SET verified=false");
		}
		await expect(actualCurrentOwnerCheck()).rejects.toThrow();
	});
	it("matches the production default-branch resolver instead of trusting a preview latest pointer", async () => {
		await client.query(
			"INSERT INTO deployment(id,project_id,status,branch) VALUES('PUBLIC-preview',$1,'success','preview')",
			[fixture.grant.projectId],
		);
		await client.query(
			"UPDATE project SET latest_deployment_id='PUBLIC-preview'",
		);
		await expect(actualCurrentOwnerCheck()).resolves.toMatchObject({
			deploymentId: fixture.grant.backend.backendDeploymentId,
		});
		await client.query(
			"INSERT INTO deployment(id,project_id,status,branch) VALUES('PUBLIC-new-main',$1,'success','main')",
			[fixture.grant.projectId],
		);
		await client.query(
			"UPDATE project SET latest_deployment_id='PUBLIC-new-main'",
		);
		await expect(actualCurrentOwnerCheck()).rejects.toThrow();
	});
}
(enabled ? describe : describe.skip)(
	"ACTUAL owned PostgreSQL current resource-owner guard",
	ownerScopeDatabaseTests,
);
