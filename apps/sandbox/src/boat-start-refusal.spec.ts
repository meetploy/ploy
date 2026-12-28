import { runInNewContext } from "node:vm";

import { ResponseError, type BoatApi } from "@boatdev/sdk";
import { afterEach, describe, expect, test, vi } from "vitest";

import {
	createSandboxRoutes,
	SandboxManager,
	type SandboxRecord,
	type SandboxStore,
} from "@meetploy/sandbox-core";
import { createSandboxToken, SANDBOX_RUNTIME_CODE } from "@meetploy/shared";

import { BoatRuntime } from "./boat-runtime.js";

import type { SandboxNamespace } from "@meetploy/shared";

const initialize = runInNewContext(
	`${SANDBOX_RUNTIME_CODE.replace("export function initializeSandbox", "function initializeSandbox")}\ninitializeSandbox;`,
	{ Response, AbortSignal },
) as (
	binding: string,
	service: { fetch: (url: string, init: RequestInit) => Promise<Response> },
	url: string,
	scope: { organizationId: string; projectId: string },
	token: string,
) => SandboxNamespace;

const refusal = (status: number, code: string) => () =>
	Promise.reject(
		new ResponseError(
			Response.json({ code, message: "private-provider-text" }, { status }),
		),
	);
const starts = (minute: number, hour: number, day: number) => ({
	minute: { limit: 12, used: 12 - minute, remaining: minute },
	hour: { limit: 60, used: 60 - hour, remaining: hour },
	day: { limit: 200, used: 200 - day, remaining: day },
});

/** A worker's binding on the real routes, manager and Boat runtime. */
async function worker(
	resume: () => Promise<never>,
	limits: ReturnType<typeof starts> | null,
) {
	vi.stubEnv("NODE_ENV", "production");
	vi.stubEnv("PLOY_AI_TOKEN_SECRET", "a-test-secret-that-is-at-least-32-chars");
	let row: SandboxRecord = {
		id: "record",
		externalId: "task",
		containerId: "bx_stopped",
		status: "sleeping",
		image: "",
		volumeName: "",
		lastActiveAt: new Date(),
	};
	const store: SandboxStore = {
		find: async () => row,
		create: async () => row,
		update: async (_id, patch) => (row = { ...row, ...patch }),
		touch: async () => {},
	};
	let state = "archived";
	const boat = {
		get: vi.fn(async () => ({ sandbox: { state, snapshotAvailable: true } })),
		limits: vi.fn(async () => {
			if (!limits) {
				throw new TypeError("fetch failed");
			}
			return { starts: limits };
		}),
		resume: vi.fn<() => Promise<unknown>>(resume),
		create: vi.fn(),
		command: vi.fn(async () => ({
			success: true,
			stdout: "ran",
			stderr: "",
			exitCode: 0,
		})),
	};
	const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
	const routes = createSandboxRoutes(
		new SandboxManager({
			store,
			runtime: new BoatRuntime({ api: boat as unknown as BoatApi }),
			prepareLaunch: async () => ({ env: {} }),
			logger,
		}),
		{ logger },
	);
	const sandbox = initialize(
		"Sandbox",
		{
			fetch: async (url, init) =>
				await routes.request(
					new URL(url).pathname.replace("/v1/sandboxes", ""),
					init,
				),
		},
		"https://sandbox.test",
		{ organizationId: "org", projectId: "project" },
		await createSandboxToken("org", "project"),
	).get("task");
	return {
		boat,
		sandbox,
		clears: () => {
			boat.resume.mockImplementation(async () => {
				state = "ready";
				return {};
			});
		},
	};
}

describe("exec on a sleeping sandbox that Boat refuses to start", () => {
	afterEach(() => vi.unstubAllEnvs());

	test.each([
		[
			"the day's starts are used up",
			"rate_limited",
			starts(3, 10, 0),
			"start_limit",
		],
		[
			"the hour's starts are used up",
			"rate_limited",
			starts(3, 0, 120),
			"start_limit",
		],
		[
			"the minute's starts are used up",
			"rate_limited",
			starts(0, 30, 120),
			"capacity",
		],
		[
			"a full minute has just passed",
			"rate_limited",
			starts(12, 30, 120),
			"capacity",
		],
		["Boat does not give the numbers", "rate_limited", null, "capacity"],
		["too many machines run", "limit_reached", starts(3, 10, 120), "capacity"],
	])(
		"%s: names it, runs nothing, and the same call works once it clears",
		async (_name, answer, limits, code) => {
			const { boat, sandbox, clears } = await worker(
				refusal(429, answer),
				limits,
			);
			for (let attempt = 0; attempt < 2; attempt++) {
				await expect(sandbox.exec("agent")).rejects.toMatchObject({
					code,
					message: expect.stringMatching(
						new RegExp(
							`^Sandbox exec failed \\(status 500\\): \\{"error":"Sandbox exec failed","code":"${code}","requestId":"[\\w-]+"\\}$`,
						),
					),
				});
			}
			expect(boat.command).not.toHaveBeenCalled();
			expect(boat.create).not.toHaveBeenCalled();

			clears();
			await expect(sandbox.exec("agent")).resolves.toMatchObject({
				stdout: "ran",
			});
			expect(boat.command).toHaveBeenCalledOnce();
			expect(boat.create).not.toHaveBeenCalled();
		},
	);
});
