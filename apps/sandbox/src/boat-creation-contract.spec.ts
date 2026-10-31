import { describe, expect, test, vi } from "vitest";

import { SandboxManager } from "@meetploy/sandbox-core";

import { BoatRuntime } from "./boat-runtime.js";

import type { BoatApi, CreateRequest } from "@boatdev/sdk";
import type { SandboxRecord, SandboxStore } from "@meetploy/sandbox-core";

const scope = {
	organizationId: "org-fixture",
	projectId: "project-fixture",
	externalId: "ploy-build:fixture",
	bindingName: "Build",
};
const launch = { machineType: "small", ttlSeconds: 600 };

function fixture(lostReplies = 0) {
	let row: SandboxRecord | null = null;
	let env = { ZZZ: "fixture-value", AAA: "a" };
	const machines = new Map<string, string>();
	const store: SandboxStore = {
		find: async () => row,
		create: async (_scope, init) => {
			row = {
				...init,
				id: "record-fixture",
				externalId: scope.externalId,
				containerId: null,
				status: "provisioning",
				lastActiveAt: new Date(),
			};
			return row;
		},
		update: async (_id, patch) => {
			if (!row) {
				throw new Error("Fixture record missing");
			}
			row = { ...row, ...patch };
			return row;
		},
		touch: async () => {},
	};
	const api = {
		create: vi.fn(async (request: CreateRequest) => {
			expect(row?.creationAttempt?.requestHash).toMatch(/^[a-f0-9]{64}$/);
			expect(request.idempotencyKey).toBe(row?.creationAttempt?.key);
			expect(row?.creationAttempt?.allocatedHandle).toBeNull();
			expect(request.createSandboxRequest).toEqual({
				ttlSeconds: 600,
				env,
				noEnv: true,
				type: "small",
				from: "template-fixture",
			});
			expect(row?.creationAttempt?.binding).toEqual({
				snapshotId: "snapshot-fixture",
				profile: null,
			});
			const key = request.idempotencyKey!;
			if (!machines.has(key)) {
				machines.set(key, `bx_fixture${machines.size + 1}`);
			}
			if (lostReplies-- > 0) {
				throw new Error("fixture_create_ack_lost");
			}
			return { sandbox: { id: machines.get(key)! } };
		}),
		getNamedSnapshot: vi.fn(async () => ({
			snapshot: { status: "ready", snapshotId: "snapshot-fixture" },
		})),
		get: vi.fn(async () => ({ sandbox: { state: "ready" } })),
		update: vi.fn(async () => ({})),
	};
	const manager = () =>
		new SandboxManager({
			store,
			runtime: new BoatRuntime({
				api: api as unknown as BoatApi,
				org: "org-fixture",
				template: "template-fixture",
				templateSnapshotId: "snapshot-fixture",
			}),
			prepareLaunch: async () => ({ env }),
		});
	return {
		api,
		manager,
		machines,
		row: () => row,
		changeEnv: () => {
			env = { ...env, ZZZ: "changed-fixture" };
		},
	};
}

describe("Boat runtime and core creation reservation contract", () => {
	test("persists the real core fingerprint before Boat create and records its allocation", async () => {
		const f = fixture();
		await expect(
			f.manager().ensureRunning(scope, launch),
		).resolves.toMatchObject({ status: "running", containerId: "bx_fixture1" });
		expect(f.api.create).toHaveBeenCalledOnce();
		expect(f.row()?.creationAttempt).toMatchObject({
			requestHash: expect.stringMatching(/^[a-f0-9]{64}$/),
			allocatedHandle: "bx_fixture1",
			binding: { snapshotId: "snapshot-fixture", profile: null },
		});
	});
	test("two lost replies and manager restarts retain one provider allocation and key", async () => {
		const f = fixture(2);
		await expect(f.manager().ensureRunning(scope, launch)).rejects.toThrow();
		const attempt = f.row()?.creationAttempt;
		expect(attempt?.requestHash).toMatch(/^[a-f0-9]{64}$/);
		await expect(f.manager().ensureRunning(scope, launch)).rejects.toThrow();
		await expect(
			f.manager().ensureRunning(scope, launch),
		).resolves.toMatchObject({ containerId: "bx_fixture1" });
		expect(f.api.create).toHaveBeenCalledTimes(3);
		expect(f.machines.size).toBe(1);
		expect(
			new Set(
				f.api.create.mock.calls.map(([request]) => request.idempotencyKey),
			),
		).toEqual(new Set([attempt?.key]));
		expect(f.row()?.creationAttempt?.requestHash).toBe(attempt?.requestHash);
		expect(f.row()?.creationAttempt?.createdAt).toBe(attempt?.createdAt);
	});
	test("body drift after a lost reply is rejected before another provider create", async () => {
		const f = fixture(1);
		await expect(f.manager().ensureRunning(scope, launch)).rejects.toThrow();
		const attempt = f.row()?.creationAttempt;
		f.changeEnv();
		await expect(
			f.manager().ensureRunning(scope, launch),
		).rejects.toMatchObject({
			cause: expect.objectContaining({
				message: expect.stringContaining("input changed"),
			}),
		});
		expect(f.api.create).toHaveBeenCalledOnce();
		expect(f.row()?.creationAttempt).toEqual(attempt);
	});
});
