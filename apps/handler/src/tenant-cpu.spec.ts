import { describe, expect, it } from "vitest";

import {
	invocationTenant,
	parseTenantCpuShareLimit,
	TenantCpuTracker,
	ThrottledTenants,
} from "./tenant-cpu.js";

import type { TraceEvent } from "@meetploy/shared";

describe("parseTenantCpuShareLimit", () => {
	it.each([
		[undefined, undefined],
		["", undefined],
		["0", undefined],
		["1", undefined],
		["abc", undefined],
		[" 0.5 ", 0.5],
	])("parses %j as %j", (raw, expected) => {
		expect(parseTenantCpuShareLimit(raw)).toBe(expected);
	});
});

describe("TenantCpuTracker", () => {
	it("refuses nobody while the thread has room", () => {
		let now = 0;
		const tracker = new TenantCpuTracker(() => now);
		tracker.record("heavy", 7_000);
		now = 500;
		expect(tracker.throttled(0.5)).toEqual([]);
	});

	it("refuses the project over its share on a busy thread", () => {
		let now = 0;
		const tracker = new TenantCpuTracker(() => now);
		tracker.record("heavy", 6_000);
		now = 2_000;
		tracker.record("light", 2_500);
		expect(tracker.throttled(0.5)).toEqual(["heavy"]);
	});

	it("spreads a long invocation over the window instead of one bucket", () => {
		let now = 0;
		const tracker = new TenantCpuTracker(() => now);
		tracker.record("heavy", 30_000);
		now = 5_000;
		expect(tracker.throttled(0.1)).toEqual([]);
	});

	it("forgets usage that has left the window", () => {
		let now = 0;
		const tracker = new TenantCpuTracker(() => now);
		tracker.record("heavy", 6_000);
		tracker.record("light", 3_000);
		now = 10_500;
		expect(tracker.throttled(0.5)).toEqual([]);
	});
});

describe("ThrottledTenants", () => {
	it("refreshes at most once a second", async () => {
		let now = 0;
		let calls = 0;
		const tail = {
			fetch: () => {
				calls++;
				return Promise.resolve(Response.json({ tenants: ["heavy", 1] }));
			},
		};
		const tenants = new ThrottledTenants(() => now);
		await tenants.refresh(tail);
		expect(tenants.has("heavy")).toBe(true);
		expect(tenants.refresh(tail)).toBeUndefined();
		now = 1_000;
		await tenants.refresh(tail);
		expect(calls).toBe(2);
	});

	it("keeps the previous set when the tail fails", async () => {
		let now = 0;
		const tenants = new ThrottledTenants(() => now);
		await tenants.refresh({
			fetch: () => Promise.resolve(Response.json({ tenants: ["heavy"] })),
		});
		now = 2_000;
		await tenants.refresh({ fetch: () => Promise.reject(new Error("down")) });
		expect(tenants.has("heavy")).toBe(true);
	});
});

describe("invocationTenant", () => {
	const event = (fields: Partial<TraceEvent>): TraceEvent =>
		({
			event: {
				request: {
					url: "https://app.example.test/",
					method: "GET",
					headers: { "x-ploy-tenant": "victim" },
				},
			},
			...fields,
		}) as TraceEvent;

	it("takes the project from the user worker's name", () => {
		expect(invocationTenant(event({ scriptName: "d-proj1-dep1-s42" }))).toBe(
			"proj1",
		);
	});

	it("trusts the dispatcher's header on the default entrypoint", () => {
		expect(invocationTenant(event({}))).toBe("victim");
	});

	it("ignores the header on a named entrypoint", () => {
		expect(
			invocationTenant(event({ entrypoint: "PloyScopedService" })),
		).toBeUndefined();
	});
});
