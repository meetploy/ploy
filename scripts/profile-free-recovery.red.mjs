import assert from "node:assert/strict";
import { test } from "node:test";
import { runInNewContext } from "node:vm";

import { SANDBOX_RUNTIME_CODE } from "../packages/shared/src/sandbox-runtime.ts";

const initialize = runInNewContext(
	SANDBOX_RUNTIME_CODE.replace(
		"export function initializeSandbox",
		"function initializeSandbox",
	) + "\ninitializeSandbox",
	{ Response },
);

function fixture() {
	const requests = [];
	const namespace = initialize(
		"Sandbox",
		{
			async fetch(url, options) {
				requests.push({ url, body: JSON.parse(options.body) });
				return Response.json({ ok: true });
			},
		},
		"https://sandbox.invalid/",
		{ organizationId: "org-fixture", projectId: "project-fixture" },
		"fixture-only-not-a-credential",
	);
	return { namespace, client: namespace.get("logical-task"), requests };
}

test("guard: actual SDK construction is allocation-free and inspection-only capability", () => {
	const { namespace, client, requests } = fixture();
	assert.deepEqual(Object.keys(namespace).sort(), ["capabilities", "get"]);
	assert.equal(client.capabilities.readOnlyInspection, true);
	assert.equal(client.capabilities.privateAttemptLeases, undefined);
	assert.equal(client.capabilities.hostedSameSessionRecovery, undefined);
	assert.equal(requests.length, 0);
});

test("guard: worker SDK must not gain arbitrary ROOT or backend issuer authority", () => {
	const { namespace, client } = fixture();
	for (const name of ["rootExec", "issueBackendToken", "provisionProfile"]) {
		assert.equal(namespace[name], undefined);
		assert.equal(client[name], undefined);
	}
});

test("RED: actual SDK is not the required profile-free fresh-attempt factory", () => {
	const { namespace } = fixture();
	assert.equal(
		typeof namespace.reserveFresh,
		"function",
		"BACKEND_FACTORY_MISSING: requires a separate trusted backend binding, not worker SDK escalation",
	);
});

test("RED: actual SDK destroy does not return a positive physical-erasure receipt", async () => {
	const { client, requests } = fixture();
	const result = await client.destroy();
	assert.equal(requests.length, 1);
	assert.equal(requests[0].url.endsWith("/logical-task/destroy"), true);
	assert.deepEqual(Object.keys(requests[0].body.scope).sort(), [
		"bindingName",
		"externalId",
		"organizationId",
		"projectId",
	]);
	assert.ok(
		result && result.status === "completed" && result.operationId,
		"TRACKED_ERASURE_RECEIPT_MISSING: destroy resolves undefined; ok/404/archive is not erasure",
	);
});

test("RED: actual SDK cannot satisfy fixed pinned recovery controls", () => {
	const { client } = fixture();
	for (const name of [
		"bootstrapPinned",
		"transferRecoveryChunk",
		"restoreRecovery",
		"startRestored",
	]) {
		assert.equal(
			typeof client[name],
			"function",
			`FIXED_RECOVERY_CONTROL_MISSING: ${name}; generic exec/writeFile is not an authorized substitute`,
		);
	}
});
for (const requirement of [
	{
		name: "first bootstrap has a platform-attested controller before application install",
		object: "namespace",
		method: "reserveFresh",
		code: "FIRST_CONTROLLER_REGISTRATION_MISSING",
	},
	{
		name: "unregistered ROOT is rejected before application bootstrap",
		object: "client",
		method: "bootstrapPinned",
		code: "UNREGISTERED_ROOT_VALIDATOR_UNAVAILABLE",
	},
	{
		name: "old controller identity cannot be replayed after ROOT restart",
		object: "client",
		method: "bootstrapPinned",
		code: "OLD_CONTROLLER_REPLAY_VALIDATOR_UNAVAILABLE",
	},
]) {
	test(`RED prerequisite: ${requirement.name}`, () => {
		const current = fixture();
		assert.equal(
			typeof current[requirement.object][requirement.method],
			"function",
			`${requirement.code}: actual SDK lacks the separate backend binding; this is NOT a controller-fencing behavior test`,
		);
	});
}
