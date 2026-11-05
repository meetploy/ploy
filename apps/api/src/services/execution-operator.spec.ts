import { createHash, createPublicKey } from "node:crypto";

import { beforeEach, describe, expect, it, vi } from "vitest";

import { executionCanonicalHash } from "@meetploy/sandbox-core";
import {
	makeResourceOwnerCertification,
	resourceOwnerProjectionFromFacts,
} from "@meetploy/sandbox-core/resource-owner";
import { resourceOwnerIssuerFixture } from "@meetploy/sandbox-core/testing/resource-owner";

import { runExecutionOperator } from "./execution-operator.js";

const mocks = vi.hoisted(() => ({
	project: vi.fn(),
	connect: vi.fn(),
	auth: vi.fn(),
	member: vi.fn(),
	source: vi.fn(),
	relay: vi.fn(),
}));
vi.mock("@meetploy/db", () => ({
	db: { query: { project: { findFirst: mocks.project } } },
	pool: { connect: mocks.connect },
	ProjectStatus: { DELETED: "deleted" },
}));
vi.mock("@/middleware/organization-role.js", () => ({
	assertOrganizationManager: mocks.member,
}));
vi.mock("./execution-resource-owner-grants.js", () => ({
	authenticatedResourceOwnerSession: mocks.auth,
}));
vi.mock("./execution-source-identity.js", () => ({
	readExecutionSourceIdentity: mocks.source,
}));
vi.mock("./execution-resource-owner-control.js", () => ({
	requestResourceOwnerControl: mocks.relay,
}));
function fixture() {
	const { issuer, grant, facts } = resourceOwnerIssuerFixture(),
		projection = resourceOwnerProjectionFromFacts(facts, grant),
		certificate = makeResourceOwnerCertification(projection, Date.now());
	const keys = issuer.publicMetadata.keys.map(({ publicKey, ...key }) => ({
		...key,
		publicKeySha256: createHash("sha256")
			.update(
				createPublicKey(publicKey).export({ type: "spki", format: "der" }),
			)
			.digest("hex"),
	}));
	const backend = keys.find((key) => key.role === "backend-response")!,
		platform = keys.find((key) => key.role === "platform-request")!;
	const source = {
		observedAt: Date.now(),
		currentHead: "c".repeat(64),
		policyRevision: 1,
		policyRevisionSource: "AuthorityControlState.revision",
		policyHash: "d".repeat(64),
		canonicalBackendOrigin: issuer.publicMetadata.backendOrigin,
		scope: projection.scope,
		issuerRevision: issuer.issuerRevision,
		keyRevision: issuer.keyRevision,
		delegationHash: issuer.publicMetadata.delegationHash,
		status: "active" as const,
		keys,
		configuredBackendSigner: {
			issuerId: issuer.id,
			keyId: backend.keyId,
			keyRevision: backend.keyRevision,
			publicKeySha256: backend.publicKeySha256,
		},
		unavailableFields: ["scope.certifiedResourceOwnerScopeHash"],
	};
	const context = {
		observedAt: Date.now(),
		bindingId: "PUBLIC-binding",
		bindingRevision: 1,
		requestPrivateKeyRef: issuer.publicMetadata.requestPrivateKeyRef,
		scope: {
			organizationId: issuer.organizationId,
			projectId: issuer.projectId,
			trustedBackendOwnerId: issuer.trustedBackendOwnerId,
			backendPrincipalId: issuer.backendPrincipalId,
			backendDeploymentId: issuer.backendDeploymentId,
		},
		key: platform,
	};
	const member = {
		id: grant.approvedBy.membershipId,
		userId: grant.approvedBy.userId,
		organizationId: grant.organizationId,
		role: grant.approvedBy.role,
		updatedAt: new Date(grant.approvedBy.membershipUpdatedAt),
	};
	const selection = {
		mode: "preview" as "preview" | "apply",
		expectedPolicyRevision: grant.policyRevision,
		expectedGrantRevision: grant.revision,
		expectedSourceHead: null as string | null,
		descriptorHash: null as string | null,
		issuer,
	};
	return {
		issuer,
		grant,
		facts,
		certificate,
		source,
		context,
		member,
		selection,
	};
}
function issuerRow(issuer: ReturnType<typeof fixture>["issuer"]) {
	return {
		id: issuer.id,
		organization_id: issuer.organizationId,
		project_id: issuer.projectId,
		trusted_backend_owner_id: issuer.trustedBackendOwnerId,
		backend_principal_id: issuer.backendPrincipalId,
		backend_deployment_id: issuer.backendDeploymentId,
		issuer_revision: issuer.issuerRevision,
		key_revision: issuer.keyRevision,
		public_key: issuer.publicKey,
		certified_resource_owner_scope_hash: issuer.certifiedResourceOwnerScopeHash,
		status: issuer.status,
		public_metadata: issuer.publicMetadata,
	};
}
function registerOperatorServiceTests() {
	let f: ReturnType<typeof fixture>,
		commands: string[],
		rows: Record<string, unknown>[],
		sessionValid: boolean,
		stamp: string;
	const release = vi.fn();
	const query = vi.fn(
		async (
			input: string | { text: string; values?: unknown[] },
			values?: unknown[],
		) => {
			const sql = typeof input === "string" ? input : input.text;
			commands.push(sql);
			if (sql.includes("AS snapshot")) {
				return { rows: [{ snapshot: structuredClone(f.facts) }], rowCount: 1 };
			}
			if (sql.includes('FROM "session"')) {
				return {
					rows: [
						{
							id: "PUBLIC-session",
							user_id: f.member.userId,
							valid: sessionValid,
						},
					],
					rowCount: 1,
				};
			}
			if (sql.includes("AS stamp FROM user_organization")) {
				return {
					rows: [
						{
							id: f.member.id,
							user_id: f.member.userId,
							organization_id: f.member.organizationId,
							role: f.member.role,
							stamp,
						},
					],
					rowCount: 1,
				};
			}
			if (sql.startsWith("SELECT id,organization_id FROM project")) {
				return {
					rows: [
						{
							id: f.issuer.projectId,
							organization_id: f.issuer.organizationId,
						},
					],
					rowCount: 1,
				};
			}
			if (sql.startsWith("SELECT * FROM trusted_backend_issuer")) {
				return { rows: structuredClone(rows), rowCount: rows.length };
			}
			if (sql.startsWith("INSERT INTO trusted_backend_issuer")) {
				rows = [issuerRow(f.issuer)];
				return { rows: [{ id: f.issuer.id }], rowCount: 1 };
			}
			if (sql.startsWith("SELECT * FROM sandbox_project_policy")) {
				return {
					rows: [
						{
							organization_id: f.issuer.organizationId,
							provider: "boat",
							source_kind: "boat-setup",
							image: null,
							disabled_at: null,
							template_name: f.grant.native.templateName,
							template_snapshot_id: f.grant.native.templateSnapshotId,
							revision: f.grant.policyRevision,
							provenance: structuredClone(f.facts.policy.provenance),
						},
					],
					rowCount: 1,
				};
			}
			if (sql.startsWith("UPDATE sandbox_project_policy")) {
				Object.assign(f.facts.policy.provenance, {
					executionRegistration: JSON.parse(String(values?.[0])),
				});
				return {
					rows: [{ provenance: structuredClone(f.facts.policy.provenance) }],
					rowCount: 1,
				};
			}
			if (sql === "ROLLBACK") {
				rows = [];
			}
			return { rows: [], rowCount: 0 };
		},
	);
	beforeEach(() => {
		vi.clearAllMocks();
		f = fixture();
		commands = [];
		rows = [];
		sessionValid = true;
		stamp = f.member.updatedAt.toISOString();
		mocks.project.mockResolvedValue({
			id: f.issuer.projectId,
			organizationId: f.issuer.organizationId,
		});
		mocks.auth.mockResolvedValue({
			userId: f.member.userId,
			sessionId: "PUBLIC-session",
		});
		mocks.member.mockResolvedValue(f.member);
		mocks.connect.mockResolvedValue({ query, release });
		mocks.source.mockImplementation(async () => structuredClone(f.source));
		mocks.relay.mockImplementation(async (_scope, action) => {
			if (action === "certification") {
				return { certificate: structuredClone(f.certificate) };
			}
			if (action === "inspect") {
				return {
					executionAuthorized: false,
					requestSigner: structuredClone(f.context),
					native: null,
				};
			}
			throw Error("PUBLIC-unexpected-action");
		});
	});
	function request() {
		return new Request("https://api.example.invalid/projects/owned/operator", {
			method: "POST",
		});
	}
	function run(
		input = f.selection,
		op: "enroll" | "pin-registration" = "enroll",
	) {
		return runExecutionOperator(request(), op, f.issuer.projectId, input);
	}
	function apply() {
		return {
			...f.selection,
			mode: "apply" as const,
			confirmation: f.issuer.projectId,
			expectedSourceHead: f.source.currentHead,
			descriptorHash: executionCanonicalHash("local-operator-descriptor", {
				operation: "enroll",
				issuer: f.issuer,
			}),
		};
	}
	it("preview uses one actual connection, concrete observations and rollback without metadata writes", async () => {
		const result = await run();
		expect(result.changed).toBe(false);
		expect(result.sourceHead).toBe(f.source.currentHead);
		expect(mocks.connect).toHaveBeenCalledTimes(1);
		expect(release).toHaveBeenCalledTimes(1);
		expect(mocks.source).toHaveBeenCalledTimes(2);
		expect(
			commands.some((sql) =>
				sql.startsWith("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY"),
			),
		).toBe(true);
		expect(commands.at(-1)).toBe("ROLLBACK");
		expect(rows).toEqual([]);
	});
	it("explicit apply verifies current session and membership before committing exactly one issuer", async () => {
		const result = await run(apply());
		expect(result.changed).toBe(true);
		expect(rows).toHaveLength(1);
		expect(commands.at(-1)).toBe("COMMIT");
		expect(
			commands.filter((sql) => sql.includes('FROM "session"')).length,
		).toBeGreaterThanOrEqual(3);
		expect(mocks.source).toHaveBeenCalledWith(
			f.source.scope,
			f.source.canonicalBackendOrigin,
		);
	});
	it.each(["confirmation", "expectedSourceHead", "descriptorHash"])(
		"apply requires explicit %s",
		async (field) => {
			const input = apply();
			Reflect.deleteProperty(input, field);
			await expect(run(input)).rejects.toThrow();
			expect(mocks.connect).not.toHaveBeenCalled();
		},
	);
	it("denies a forged organization before connecting or observing credentials", async () => {
		f.selection.issuer.organizationId = "other";
		await expect(run()).rejects.toThrow();
		expect(mocks.connect).not.toHaveBeenCalled();
		expect(mocks.source).not.toHaveBeenCalled();
	});
	it("denies a changed descriptor hash before connecting", async () => {
		await expect(
			run({ ...apply(), descriptorHash: "f".repeat(64) }),
		).rejects.toThrow();
		expect(mocks.connect).not.toHaveBeenCalled();
	});
	it("denies stale Source head and releases the actual connection", async () => {
		await expect(
			run({ ...apply(), expectedSourceHead: "f".repeat(64) }),
		).rejects.toThrow("EXECUTION_OPERATOR_DENIED");
		expect(rows).toEqual([]);
		expect(release).toHaveBeenCalledTimes(1);
	});
	it("denies current policy revision mismatch before remote observations", async () => {
		await expect(
			run({
				...f.selection,
				expectedPolicyRevision: f.selection.expectedPolicyRevision + 1,
			}),
		).rejects.toThrow("EXECUTION_OPERATOR_DENIED");
		expect(mocks.source).not.toHaveBeenCalled();
		expect(release).toHaveBeenCalledTimes(1);
	});
	it("a Source scope mismatch cannot enroll or leave a transaction open", async () => {
		mocks.source.mockImplementation(async () => ({
			...structuredClone(f.source),
			scope: { ...f.source.scope, backendPrincipalId: "other" },
		}));
		await expect(run(apply())).rejects.toThrow("EXECUTION_OPERATOR_DENIED");
		expect(rows).toEqual([]);
		expect(release).toHaveBeenCalledTimes(1);
	});
	it("session expiration during the final Source read is rechecked before commit", async () => {
		let count = 0;
		mocks.source.mockImplementation(async () => {
			if (++count === 2) {
				sessionValid = false;
			}
			return structuredClone(f.source);
		});
		await expect(run(apply())).rejects.toThrow("EXECUTION_OPERATOR_DENIED");
		expect(rows).toEqual([]);
		expect(commands.at(-1)).toBe("ROLLBACK");
	});
	it("a caller membership stamp change cannot retain standing enrollment approval", async () => {
		let count = 0;
		mocks.source.mockImplementation(async () => {
			if (++count === 2) {
				stamp = "2027-01-01T00:00:00.000Z";
			}
			return structuredClone(f.source);
		});
		await expect(run(apply())).rejects.toThrow("EXECUTION_OPERATOR_DENIED");
		expect(rows).toEqual([]);
	});
	it("a missing native certificate is not replaced by proposed metadata", async () => {
		mocks.relay.mockImplementation(async () => ({ certificate: null }));
		await expect(run(apply())).rejects.toThrow("EXECUTION_OPERATOR_DENIED");
		expect(rows).toEqual([]);
		expect(mocks.source).not.toHaveBeenCalled();
	});
	it("rejects caller supplied URL/readers/credential references in the public selection", async () => {
		await expect(
			run({
				...f.selection,
				sourceUrl: "https://attacker.invalid",
				root: {},
				credentialRef: "caller",
			} as never),
		).rejects.toThrow();
		expect(mocks.connect).not.toHaveBeenCalled();
	});
	it("pin registration is explicit alias approval against independently observed snapshot/controller facts", async () => {
		rows = [issuerRow(f.issuer)];
		const registration = {
			provider: "boat" as const,
			image: "PUBLIC-native-alias",
			platformControllerSha256: "d".repeat(64),
		};
		const recipe = {
			provider: "boat",
			providerOrg: f.grant.native.organizationId,
			template: f.grant.native.templateName,
			snapshotId: f.grant.native.templateSnapshotId,
			machineType: "small",
			platformControllerSha256: registration.platformControllerSha256,
			configurationPolicyRevision: f.grant.policyRevision,
			policyPublicationHash: "b".repeat(64),
		};
		const base = mocks.relay.getMockImplementation()!;
		mocks.relay.mockImplementation(async (scope, action) =>
			action === "pin-metadata"
				? {
						pinMetadata: {
							observedAt: Date.now(),
							organizationId: f.issuer.organizationId,
							projectId: f.issuer.projectId,
							backendDeploymentId: f.issuer.backendDeploymentId,
							provider: "boat",
							sourceKind: "boat-setup",
							accountId: f.grant.native.accountId,
							nativeOrganizationId: f.grant.native.organizationId,
							templateName: f.grant.native.templateName,
							templateSnapshotId: f.grant.native.templateSnapshotId,
							platformControllerSha256: registration.platformControllerSha256,
							grantId: f.grant.grantId,
							grantRevision: f.grant.revision,
							policyRevision: f.grant.policyRevision,
							recipe,
						},
					}
				: base(scope, action),
		);
		const input = {
			...apply(),
			registration,
			descriptorHash: executionCanonicalHash("local-operator-descriptor", {
				operation: "pin-registration",
				issuer: f.issuer,
				registration,
			}),
		};
		const result = await runExecutionOperator(
			request(),
			"pin-registration",
			f.issuer.projectId,
			input,
		);
		expect(result.changed).toBe(true);
		expect(commands.at(-1)).toBe("COMMIT");
		expect(
			mocks.relay.mock.calls.filter((call) => call[1] === "pin-metadata"),
		).toHaveLength(2);
		expect(f.facts.policy.provenance.executionResourceOwnerGrant).toEqual(
			f.grant,
		);
	});
	it("precommit authentication cannot consume the original observation budget and still commit", async () => {
		let clock = Date.now(),
			jumped = false;
		const now = vi.spyOn(Date, "now").mockImplementation(() => clock);
		const original = query.getMockImplementation()!;
		query.mockImplementation(async (input, values) => {
			const sql = typeof input === "string" ? input : input.text;
			if (sql.includes('FROM "session"') && rows.length === 1 && !jumped) {
				clock += 5001;
				jumped = true;
			}
			return await original(input, values);
		});
		try {
			await expect(run(apply())).rejects.toThrow("EXECUTION_OPERATOR_DENIED");
			expect(jumped).toBe(true);
			expect(rows).toEqual([]);
			expect(commands.at(-1)).toBe("ROLLBACK");
			expect(commands).not.toContain("COMMIT");
		} finally {
			query.mockImplementation(original);
			now.mockRestore();
		}
	});
}
describe(
	"concrete authenticated execution operator",
	registerOperatorServiceTests,
);
