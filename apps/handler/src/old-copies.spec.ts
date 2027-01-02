import { beforeEach, describe, expect, it } from "vitest";

import { OldCopies, replacedWorkerDropAfterMs } from "./old-copies.js";

const DROP_AFTER_MS = 60_000;
const HOST = "app.example.com";
const COMMIT_HOST = "app--abc1234.example.com";

describe("OldCopies", () => {
	let now: number;
	let dropped: string[];
	let copies: OldCopies;

	beforeEach(() => {
		now = 1_000_000;
		dropped = [];
		copies = new OldCopies(() => now);
	});

	function request(
		host: string,
		deploymentId: string,
		{ loaderId = deploymentId, bindings = {} as Record<string, string> } = {},
	): void {
		copies.resolved(host, {
			deploymentId,
			immutable: host === COMMIT_HOST,
			serviceBindings: Object.entries(bindings).map(
				([bindingName, targetDeploymentId]) => ({
					bindingName,
					targetHost: "api.example.com",
					targetDeploymentId,
				}),
			),
		});
		copies.used(loaderId, deploymentId);
		sweep();
	}

	function sweep(): void {
		copies.sweep(DROP_AFTER_MS, (loaderId) => dropped.push(loaderId));
	}

	function wait(ms: number): void {
		now += ms;
		sweep();
	}

	it("drops the old copy a minute after the deploy", () => {
		request(HOST, "old");
		wait(3_600_000);
		request(HOST, "new");
		wait(DROP_AFTER_MS - 1_000);
		expect(dropped).toEqual([]);
		wait(1_000);
		expect(dropped).toEqual(["old"]);
		wait(3_600_000);
		expect(dropped).toEqual(["old"]);
	});

	it("waits until nobody asks for the old copy any more", () => {
		request(HOST, "old");
		request(HOST, "new");
		for (let i = 0; i < 5; i++) {
			wait(DROP_AFTER_MS - 1_000);
			copies.used("old", "old");
		}
		expect(dropped).toEqual([]);
		wait(DROP_AFTER_MS);
		expect(dropped).toEqual(["old"]);
	});

	it("keeps both copies when a rollback follows soon", () => {
		request(HOST, "old");
		request(HOST, "new");
		wait(30_000);
		request(HOST, "old");
		wait(30_000);
		request(HOST, "old");
		wait(29_000);
		expect(dropped).toEqual([]);
		wait(1_000);
		expect(dropped).toEqual(["new"]);
	});

	it("drops every copy but the last after several deploys", () => {
		for (const id of ["one", "two", "three", "four"]) {
			request(HOST, id);
			wait(5_000);
		}
		wait(DROP_AFTER_MS);
		expect(dropped).toEqual(["one", "two", "three"]);
	});

	it("drops a copy again that a late request to its own address loaded", () => {
		request(COMMIT_HOST, "old");
		request(HOST, "old");
		request(HOST, "new");
		wait(DROP_AFTER_MS);
		expect(dropped).toEqual(["old"]);

		wait(DROP_AFTER_MS);
		request(COMMIT_HOST, "old");
		wait(DROP_AFTER_MS - 1_000);
		expect(dropped).toEqual(["old"]);
		wait(1_000);
		expect(dropped).toEqual(["old", "old"]);
	});

	it("keeps a deployment that another host goes on serving", () => {
		request("moved.example.com", "shared");
		request(HOST, "shared");
		request("moved.example.com", "other");
		wait(DROP_AFTER_MS - 1_000);
		request(HOST, "shared");
		wait(DROP_AFTER_MS - 1_000);
		request(HOST, "shared");
		wait(3_600_000);
		expect(dropped).toEqual([]);

		request(HOST, "newer");
		wait(DROP_AFTER_MS);
		expect(dropped).toEqual(["shared"]);
	});

	it("keeps what an idle production address serves when a branch moves on", () => {
		request(HOST, "d1");
		request("app---main.example.com", "d1");
		request("app---main.example.com", "d2");
		wait(61_000);
		wait(3_600_000);
		expect(dropped).toEqual([]);

		request(HOST, "d2");
		wait(DROP_AFTER_MS);
		expect(dropped).toEqual(["d1"]);
	});

	it("keeps a deployment that only gets deliveries after a rollback", () => {
		request(HOST, "d1");
		request(HOST, "d2");
		wait(DROP_AFTER_MS);
		expect(dropped).toEqual(["d1"]);
		for (let i = 0; i < 3; i++) {
			copies.used("d1", "d1", true);
			wait(300_000);
		}
		expect(dropped).toEqual(["d1"]);

		request(HOST, "d1");
		request(HOST, "d3");
		wait(DROP_AFTER_MS);
		expect(dropped).toEqual(["d1", "d2", "d1"]);
	});

	it("does not keep the old copy for a delivery from before the deploy", () => {
		request(HOST, "old");
		request(HOST, "new");
		wait(5_000);
		copies.used("old", "old", true);
		wait(DROP_AFTER_MS);
		expect(dropped).toEqual(["old"]);
	});

	it("drops what only a removed binding or a commit address led to", () => {
		const bindings = { API: "api-1" };
		request(COMMIT_HOST, "app-1", { bindings });
		request(HOST, "app-1", { bindings });
		request("api.example.com", "api-1");
		request("api.example.com", "api-2");
		wait(DROP_AFTER_MS);
		expect(dropped).toEqual([]);
		request(HOST, "app-2");
		wait(DROP_AFTER_MS);
		expect(dropped.sort()).toEqual(["api-1", "app-1"]);
	});

	it("waits for a host that learns of the deploy later", () => {
		request("www.example.com", "old");
		request(HOST, "old");
		request(HOST, "new");
		wait(3_000);
		request("www.example.com", "old");
		wait(DROP_AFTER_MS);
		expect(dropped).toEqual([]);
		request("www.example.com", "new");
		wait(DROP_AFTER_MS);
		expect(dropped).toEqual(["old"]);
	});

	it("keeps what an idle custom domain that looks like a commit address serves", () => {
		request("my--shop.com", "d1");
		request("app---main.example.com", "d1");
		request("app---main.example.com", "d2");
		wait(3_600_000);
		expect(dropped).toEqual([]);
	});

	it("keeps a deployment that only a cron app without requests is bound to", () => {
		request("api.example.com", "api-1");
		request("api.example.com", "api-2");
		wait(DROP_AFTER_MS);
		expect(dropped).toEqual(["api-1"]);
		for (let i = 0; i < 3; i++) {
			copies.used("cron", "cron", true);
			copies.used("api-1", "api-1", true);
			wait(300_000);
		}
		expect(dropped).toEqual(["api-1"]);
	});

	it("keeps every deployment of a chain of bindings", () => {
		for (const project of ["b", "c"]) {
			request(`${project}.example.com`, `${project}-1`);
			request(`${project}.example.com`, `${project}-2`);
		}
		wait(DROP_AFTER_MS);
		expect(dropped).toEqual(["b-1", "c-1"]);
		for (let i = 0; i < 3; i++) {
			// Only the first one has an address, and its binding leads to b-1.
			request(HOST, "a", { bindings: { B: "b-1" } });
			copies.used("b-1", "b-1", true);
			copies.used("c-1", "c-1", true);
			wait(300_000);
		}
		expect(dropped).toEqual(["b-1", "c-1"]);
	});

	function call(deploymentId: string, caller: string): void {
		copies.used(deploymentId, deploymentId, false, caller);
	}

	it("keeps what a cron app that only gets deliveries calls", () => {
		for (const project of ["cron", "api"]) {
			request(`${project}.example.com`, `${project}-1`);
			request(`${project}.example.com`, `${project}-2`);
		}
		wait(DROP_AFTER_MS);
		expect(dropped).toEqual(["cron-1", "api-1"]);
		// Both are rolled back, and this handler gets no request that shows it.
		for (let i = 0; i < 3; i++) {
			copies.used("cron-1", "cron-1", true);
			call("api-1", "cron-1");
			wait(300_000);
		}
		expect(dropped).toEqual(["cron-1", "api-1"]);
	});

	it("keeps every deployment of a chain of calls while the first is needed", () => {
		for (const project of ["a", "b", "c"]) {
			request(`${project}.example.com`, `${project}-1`);
		}
		for (const project of ["b", "c"]) {
			request(`${project}.example.com`, `${project}-2`);
		}
		wait(DROP_AFTER_MS);
		expect(dropped).toEqual(["b-1", "c-1"]);
		for (let i = 0; i < 3; i++) {
			call("b-1", "a-1");
			call("c-1", "b-1");
			wait(300_000);
		}
		expect(dropped).toEqual(["b-1", "c-1"]);

		request("a.example.com", "a-2");
		wait(DROP_AFTER_MS);
		expect(dropped.slice(2).sort()).toEqual(["a-1", "b-1", "c-1"]);
	});

	it("drops an old copy again that has called itself", () => {
		request(HOST, "old");
		request(HOST, "new");
		wait(DROP_AFTER_MS);
		for (let i = 1; i <= 3; i++) {
			expect(dropped).toEqual(Array(i).fill("old"));
			// A late visitor gets a stale page, which the old copy refreshes.
			request(COMMIT_HOST, "old");
			call("old", "old");
			wait(DROP_AFTER_MS);
		}
	});

	it("drops what only a stream on an old copy has called, once it ends", () => {
		request("api.example.com", "api-1");
		request(HOST, "app-1", { bindings: { API: "api-1" } });
		request("api.example.com", "api-2");
		request(HOST, "app-2", { bindings: { API: "api-2" } });
		for (let i = 0; i < 10; i++) {
			wait(30_000);
			call("api-1", "app-1");
		}
		expect(dropped).toEqual(["app-1"]);
		wait(DROP_AFTER_MS);
		expect(dropped).toEqual(["app-1", "api-1"]);
	});

	it("drops two old copies that only call each other", () => {
		request("a.example.com", "a-1");
		request("b.example.com", "b-1");
		request("b.example.com", "b-2");
		wait(DROP_AFTER_MS);
		expect(dropped).toEqual(["b-1"]);
		// This call counts, until its caller is replaced as well.
		call("b-1", "a-1");
		wait(300_000);
		expect(dropped).toEqual(["b-1"]);

		request("a.example.com", "a-2");
		for (let i = 0; i < 4; i++) {
			call("a-1", "b-1");
			call("b-1", "a-1");
			wait(30_000);
		}
		expect(dropped).toEqual(["b-1"]);
		wait(30_000);
		expect(dropped.slice(1).sort()).toEqual(["a-1", "b-1"]);
	});

	it("drops both old copies when a bound project is deployed", () => {
		const before = { loaderId: "app-a", bindings: { API: "api-1" } };
		const after = { loaderId: "app-b", bindings: { API: "api-2" } };
		request(HOST, "app", before);
		copies.used("api-1", "api-1");
		request(HOST, "app", after);
		copies.used("api-2", "api-2");
		wait(DROP_AFTER_MS - 1_000);
		request(HOST, "app", after);
		expect(dropped).toEqual([]);
		wait(1_000);
		expect(dropped.sort()).toEqual(["api-1", "app-a"]);
		wait(3_600_000);
		expect(dropped).toHaveLength(2);
	});

	it("keeps the deployments that different branches of a project are bound to", () => {
		for (let i = 0; i < 3; i++) {
			request(HOST, "app", { bindings: { API: "api-main" } });
			request("staging.example.com", "staging", {
				bindings: { API: "api-staging", LIVE_API: "api-main" },
			});
			copies.used("api-main", "api-main");
			copies.used("api-staging", "api-staging");
			wait(i * DROP_AFTER_MS);
		}
		expect(dropped).toEqual([]);
	});

	it("never drops a copy that nothing has replaced", () => {
		request(HOST, "only");
		request("other.example.com", "another");
		copies.resolved(HOST, {});
		wait(86_400_000);
		expect(dropped).toEqual([]);
	});
});

describe("replacedWorkerDropAfterMs", () => {
	it.each([
		[undefined, 60_000],
		["", 60_000],
		["soon", 60_000],
		["-1", 60_000],
		["0", 0],
		[" 90000 ", 90_000],
	])("reads %j as %i", (raw, expected) => {
		expect(replacedWorkerDropAfterMs(raw)).toBe(expected);
	});
});
