import { describe, expect, test } from "vitest";

import { dispatchDeployments } from "./deployment-dispatch.js";
import { Semaphore } from "./lock-manager.js";

interface Pending {
	id: string;
	hosted: boolean;
}

function harness(localSlots: number) {
	const slots = new Semaphore(localSlots);
	const inFlight = new Set<string>();
	const running = new Map<string, () => void>();
	const dispatch = (pending: Pending[]) =>
		dispatchDeployments(pending, {
			localSlots: slots,
			inFlight,
			isHosted: (deployment) => deployment.hosted,
			run: (deployment) =>
				new Promise<void>((resolve) => {
					running.set(deployment.id, resolve);
				}),
		});
	const finish = async (id: string) => {
		running.get(id)?.();
		running.delete(id);
		await new Promise((resolve) => setTimeout(resolve, 0));
	};
	return { slots, inFlight, running, dispatch, finish };
}

const hosted = (id: string): Pending => ({ id, hosted: true });
const local = (id: string): Pending => ({ id, hosted: false });

describe("dispatchDeployments", () => {
	test("starts every hosted build regardless of the local cap", () => {
		const h = harness(0);
		const pending = Array.from({ length: 12 }, (_, i) => hosted(`h${i}`));
		expect(h.dispatch(pending)).toBe(12);
		expect(h.running.size).toBe(12);
	});

	test("caps local builds at the free slots and leaves the rest pending", async () => {
		const h = harness(2);
		expect(h.dispatch([local("a"), local("b"), local("c")])).toBe(2);
		expect([...h.running.keys()]).toEqual(["a", "b"]);
		expect(h.slots.getAvailablePermits()).toBe(0);

		await h.finish("a");
		expect(h.slots.getAvailablePermits()).toBe(1);
		expect(h.dispatch([local("c")])).toBe(1);
		expect(h.running.has("c")).toBe(true);
	});

	test("hosted builds behind a full local queue still start", () => {
		const h = harness(1);
		expect(h.dispatch([local("a"), local("b"), hosted("h")])).toBe(2);
		expect([...h.running.keys()]).toEqual(["a", "h"]);
	});

	test("never starts a deployment twice while it runs", async () => {
		const h = harness(3);
		expect(h.dispatch([hosted("h"), local("a")])).toBe(2);
		expect(h.dispatch([hosted("h"), local("a")])).toBe(0);
		expect(h.slots.getAvailablePermits()).toBe(2);

		await h.finish("h");
		expect(h.inFlight.has("h")).toBe(false);
		expect(h.dispatch([hosted("h")])).toBe(1);
	});

	test("releases the local slot when a run fails", async () => {
		const slots = new Semaphore(1);
		const inFlight = new Set<string>();
		dispatchDeployments([local("a")], {
			localSlots: slots,
			inFlight,
			isHosted: () => false,
			run: () => Promise.reject(new Error("boom")),
		});
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(slots.getAvailablePermits()).toBe(1);
		expect(inFlight.size).toBe(0);
	});
});
