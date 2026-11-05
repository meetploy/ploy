import { createHash } from "node:crypto";

import { describe, expect, it, vi } from "vitest";

import { BoatRuntime } from "./boat-runtime.js";

import type { BoatApi } from "@boatdev/sdk";
import type { RuntimeLaunchSpec } from "@meetploy/sandbox-core";

function requestHash(value: unknown) {
	return createHash("sha256")
		.update(
			JSON.stringify(value, (_key, item) =>
				item && typeof item === "object" && !Array.isArray(item)
					? Object.fromEntries(
							Object.entries(item).sort(([a], [b]) =>
								a < b ? -1 : a > b ? 1 : 0,
							),
						)
					: item,
			),
		)
		.digest("hex");
}
function nativeRuntimeFixture() {
	let sequence = 0;
	const api = {
		create: vi.fn(async (_input: unknown) => ({
			sandbox: { id: `bx_PUBLIC${++sequence}` },
		})),
		get: vi.fn(async () => ({ sandbox: { state: "ready" } })),
		getNamedSnapshot: vi.fn(async () => ({
			snapshot: { status: "ready", snapshotId: "PUBLIC-snapshot" },
		})),
	};
	const runtime = new BoatRuntime({
		api: api as unknown as BoatApi,
		org: "PUBLIC-reassignable-alias",
	});
	const reservations: { id: string; hash: string; context: unknown }[] = [];
	const spec = (id: string, org: string): RuntimeLaunchSpec => ({
		id,
		projectId: "PUBLIC-project",
		image: "private-controller-native",
		volumeName: "private-controller-native",
		env: {},
		controllerBootstrapOnly: true,
		privateNativeOrganizationId: org,
		assertCreateAuthorized: vi.fn(),
		absoluteExpiresAt: Date.now() + 120000,
		ttlSeconds: 60,
		machineType: "small",
		template: "PUBLIC-template",
		templateSnapshotId: "PUBLIC-snapshot",
		reserveCreation: async (hash, _binding, context) => {
			reservations.push({ id, hash, context });
			return `PUBLIC-key-${id}`;
		},
		onAllocated: async () => undefined,
	});
	return { api, runtime, spec, reservations };
}
function nativeOrgPinTests() {
	it("sends the actual certified ID, binds its body hash and persists original org context instead of a mutable alias", async () => {
		const f = nativeRuntimeFixture();
		await f.runtime.launch(f.spec("PUBLIC-one", "team_PUBLIC-pinned"));
		const sent = f.api.create.mock.calls[0][0] as Record<string, unknown>;
		const { idempotencyKey: _key, ...body } = sent;
		expect(body.org).toBe("team_PUBLIC-pinned");
		expect(f.reservations[0].hash).toBe(requestHash(body));
		expect(f.reservations[0].hash).not.toBe(
			requestHash({ ...body, org: "PUBLIC-reassignable-alias" }),
		);
		expect(f.reservations[0].context).toMatchObject({
			providerOrg: "team_PUBLIC-pinned",
		});
	});
	it("isolates concurrent organization pins on one runtime without shared mutable config", async () => {
		const f = nativeRuntimeFixture();
		await Promise.all([
			f.runtime.launch(f.spec("PUBLIC-one", "team_PUBLIC-one")),
			f.runtime.launch(f.spec("PUBLIC-two", "team_PUBLIC-two")),
		]);
		expect(
			f.api.create.mock.calls.map((call) => (call[0] as any).org).sort(),
		).toEqual(["team_PUBLIC-one", "team_PUBLIC-two"]);
		expect(
			f.reservations.map((value) => (value.context as any).providerOrg).sort(),
		).toEqual(["team_PUBLIC-one", "team_PUBLIC-two"]);
	});
	it.each(["ordinary", "boolean-only", "missing-reservation"])(
		"rejects %s field injection before any SDK call",
		async (kind) => {
			const f = nativeRuntimeFixture(),
				spec = f.spec("PUBLIC-invalid", "team_PUBLIC-pinned");
			if (kind === "ordinary") {
				spec.controllerBootstrapOnly = false;
			}
			if (kind === "boolean-only") {
				spec.assertCreateAuthorized = undefined;
			}
			if (kind === "missing-reservation") {
				spec.reserveCreation = undefined;
			}
			await expect(f.runtime.launch(spec)).rejects.toThrow();
			expect(f.api.create).not.toHaveBeenCalled();
		},
	);
}
describe("host-internal private native organization ID pin", nativeOrgPinTests);
