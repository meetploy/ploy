import { afterEach, describe, expect, test, vi } from "vitest";

import { BoatRuntime } from "./boat-runtime.js";

import type { BoatApi } from "@boatdev/sdk";

const spec = {
	id: "record",
	projectId: "project",
	image: "",
	volumeName: "",
	env: {},
	ttlSeconds: 600,
	reserveCreation: async () => "private-profile-create-key",
};
afterEach(() => vi.restoreAllMocks());
function leaseBoatTests() {
	test("create provider TTL is clipped at the actual API call after template lookup", async () => {
		let now = 2_000_000_000_000;
		vi.spyOn(Date, "now").mockImplementation(() => now);
		const create = vi.fn().mockResolvedValue({ sandbox: { id: "bx_created" } });
		const api = {
			create,
			update: vi.fn().mockResolvedValue({}),
			get: vi.fn().mockResolvedValue({ sandbox: { state: "ready" } }),
			getNamedSnapshot: vi.fn(async () => {
				now += 4000;
				return { snapshot: { status: "ready", snapshotId: "snapshot" } };
			}),
		} as unknown as BoatApi;
		await new BoatRuntime({ api }).launch({
			...spec,
			template: "template",
			templateSnapshotId: "snapshot",
			absoluteExpiresAt: now + 10999,
		});
		expect(create).toHaveBeenCalledWith(
			expect.objectContaining({
				createSandboxRequest: expect.objectContaining({
					ttlSeconds: 2,
					noEnv: true,
				}),
			}),
		);
	});
	test("every resume retry recomputes the remaining absolute deadline", async () => {
		let now = 2_000_000_000_000;
		vi.spyOn(Date, "now").mockImplementation(() => now);
		const resume = vi.fn(async (_request: unknown) => {
			now += 2000;
			return {};
		});
		const get = vi
			.fn()
			.mockResolvedValueOnce({
				sandbox: { state: "archived", snapshotAvailable: true },
			})
			.mockResolvedValue({
				sandbox: { state: "running", snapshotAvailable: true },
			});
		const api = { get, resume } as unknown as BoatApi;
		await new BoatRuntime({ api }).launch({
			...spec,
			previousHandle: "bx_cached",
			absoluteExpiresAt: now + 10999,
		});
		expect(resume.mock.calls[0]?.[0]).toMatchObject({
			resumeRequest: { ttlSeconds: 10, noEnv: true },
		});
	});
	test("expired absolute lease performs no provider create, resume or get", async () => {
		const create = vi.fn(),
			resume = vi.fn(),
			get = vi.fn();
		const api = { create, resume, get } as unknown as BoatApi;
		await expect(
			new BoatRuntime({ api }).launch({
				...spec,
				previousHandle: "bx_cached",
				absoluteExpiresAt: Date.now(),
			}),
		).rejects.toThrow("LEASE_EXPIRED");
		expect(create).not.toHaveBeenCalled();
		expect(resume).not.toHaveBeenCalled();
		expect(get).not.toHaveBeenCalled();
	});
	test("a missing leased provider instance never silently provisions a replacement", async () => {
		const create = vi.fn();
		const api = {
			get: vi.fn().mockResolvedValue({ sandbox: { state: "missing" } }),
			create,
		} as unknown as BoatApi;
		await expect(
			new BoatRuntime({ api }).launch({
				...spec,
				previousHandle: "bx_missing",
				absoluteExpiresAt: Date.now() + 60000,
			}),
		).rejects.toThrow("PROTECTION_UNAVAILABLE");
		expect(create).not.toHaveBeenCalled();
	});
	test("reservation delay never changes a pinned create body or sends an extended old TTL", async () => {
		let now = 2_000_000_000_000;
		vi.spyOn(Date, "now").mockImplementation(() => now);
		const create = vi.fn();
		const reserveCreation = vi.fn(async () => {
			now += 2000;
			return "same-create-key";
		});
		const api = { create } as unknown as BoatApi;
		await expect(
			new BoatRuntime({ api }).launch({
				...spec,
				absoluteExpiresAt: now + 10999,
				reserveCreation,
			}),
		).rejects.toThrow("PRIVATE_PROFILE_OPERATION_UNCERTAIN");
		expect(reserveCreation).toHaveBeenCalledOnce();
		expect(create).not.toHaveBeenCalled();
	});
}
describe("Boat absolute execution lease transport", leaseBoatTests);
