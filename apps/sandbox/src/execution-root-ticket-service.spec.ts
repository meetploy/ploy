import { describe, expect, it, vi } from "vitest";

import { createPrivateExecutionRootTicketService } from "./execution-root-ticket-service.js";

const fixture = vi.hoisted(() => ({
	bundle: Object.freeze({ sha256: "a".repeat(64), bytes: 1 }),
	constructions: 0,
}));
vi.mock("./boat-runtime.js", () => ({
	BoatRuntime: class {
		constructor() {
			fixture.constructions++;
		}
	},
}));
vi.mock("./execution-controller-bundle.js", () => ({
	executionControllerBundleMaterial: (bundle: unknown) => {
		if (bundle !== fixture.bundle) {
			throw Error("unrecognized artifact");
		}
		return { ...fixture.bundle, source: "x" };
	},
}));
describe("private actual-composition Root ticket constructor", () => {
	it("rejects an unrecognized serialized descriptor before runtime construction", () => {
		const before = fixture.constructions;
		expect(() =>
			createPrivateExecutionRootTicketService(
				{ ...fixture.bundle },
				{ operatorOrigin: "https://ploy.invalid" },
			),
		).toThrow();
		expect(fixture.constructions).toBe(before);
	});
	it("requires explicit immutable HTTPS operator config with no inferred fallback", () => {
		for (const config of [
			undefined,
			{},
			{ operatorOrigin: "http://ploy.invalid" },
			{ operatorOrigin: "https://ploy.invalid", transport: () => undefined },
		]) {
			expect(() =>
				createPrivateExecutionRootTicketService(fixture.bundle, config),
			).toThrow();
		}
	});
	it("rejects extra constructor authority knobs without inspecting getters", () => {
		let reads = 0;
		const injected = {
			get store() {
				reads++;
				throw Error("getter");
			},
		};
		expect(() =>
			Reflect.apply(createPrivateExecutionRootTicketService, undefined, [
				fixture.bundle,
				{ operatorOrigin: "https://ploy.invalid" },
				injected,
			]),
		).toThrow();
		expect(reads).toBe(0);
	});
	it("exposes only fixed provisioning and explicit historical read, not caller ownership or execution", () => {
		const service = createPrivateExecutionRootTicketService(fixture.bundle, {
			operatorOrigin: "https://ploy.invalid",
		});
		expect(Object.keys(service).sort()).toEqual(["provision", "readCompleted"]);
		expect(Object.isFrozen(service)).toBe(true);
		expect(JSON.stringify(service)).toBe("{}");
	});
});
it("uses one fixed failure code for invalid public arguments without reflecting payloads", async () => {
	const service = createPrivateExecutionRootTicketService(fixture.bundle, {
		operatorOrigin: "https://ploy.invalid",
	});
	await expect(
		service.provision(
			{
				organizationId: "org",
				projectId: "project",
				allocationId: "allocation",
				unexpected: "PRIVATE-PAYLOAD",
			} as never,
			"attempt",
		),
	).rejects.toThrow("EXECUTION_ROOT_TICKET_UNAVAILABLE");
	await expect(
		service.readCompleted(
			{
				organizationId: "org",
				projectId: "project",
				allocationId: "allocation",
				unexpected: "PRIVATE-PAYLOAD",
			} as never,
			"attempt",
		),
	).rejects.toThrow("EXECUTION_ROOT_TICKET_UNAVAILABLE");
});
