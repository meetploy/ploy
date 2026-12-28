import { randomBytes, randomUUID } from "node:crypto";

import {
	afterAll,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vitest";

import { db, eq, inArray, tables } from "@meetploy/db";

import {
	AUTH_HOOK_DELIVERY_RETRY_DELAYS_MS,
	deploymentAuthHookCall,
	processAuthHookDeliveries,
	sendAuthAfterHook,
} from "./auth-hook-delivery.js";

import type * as Affinity from "./handler-affinity.js";

const { handlerInternalFetch } = vi.hoisted(() => ({
	handlerInternalFetch: vi.fn(),
}));

vi.mock("./handler-affinity.js", async (importOriginal) => ({
	...(await importOriginal<typeof Affinity>()),
	handlerInternalFetch,
}));

const suffix = randomBytes(6).toString("hex");
let organizationId: string;
let projectId: string;
let hooksOffProjectId: string;

function target(project = projectId) {
	return {
		projectId: project,
		deploymentId: "deployment",
		host: "app.example.com",
	};
}

function hookEvent() {
	return {
		id: randomUUID(),
		occurredAt: new Date().toISOString(),
		user: { id: "u" },
	};
}

async function stored(id: string) {
	return await db.query.authHookDelivery.findFirst({ where: { id } });
}

async function makeDue(id: string, values: { attempts?: number } = {}) {
	await db
		.update(tables.authHookDelivery)
		.set({ nextAttemptAt: new Date(Date.now() - 1000), ...values })
		.where(eq(tables.authHookDelivery.id, id));
}

function sentEvents(): unknown[] {
	return handlerInternalFetch.mock.calls.map(
		([, , init]) =>
			(JSON.parse((init as RequestInit).body as string) as { event: unknown })
				.event,
	);
}

beforeAll(async () => {
	const [organization] = await db
		.insert(tables.organization)
		.values({ name: `Auth hooks ${suffix}` })
		.returning();
	organizationId = organization.id;
	const [project, hooksOff] = await db
		.insert(tables.project)
		.values(
			["on", "off"].map((name) => ({
				name: `auth-hooks-${name}-${suffix}`,
				organizationId,
				deploymentUrl: `auth-hooks-${name}-${suffix}.example.test`,
			})),
		)
		.returning();
	projectId = project.id;
	hooksOffProjectId = hooksOff.id;
	const databases = await db
		.insert(tables.database)
		.values(
			[projectId, hooksOffProjectId].map((id) => ({
				name: `auth-${id}`,
				organizationId,
			})),
		)
		.returning();
	await db.insert(tables.projectAuthBinding).values(
		[projectId, hooksOffProjectId].map((id, index) => ({
			projectId: id,
			databaseId: databases[index].id,
			bindingName: "AUTH_DB",
			jwtSecret: "secret",
			hooksEnabled: id === projectId,
		})),
	);
});

afterAll(async () => {
	await db
		.delete(tables.project)
		.where(inArray(tables.project.id, [projectId, hooksOffProjectId]));
	await db
		.delete(tables.organization)
		.where(eq(tables.organization.id, organizationId));
});

beforeEach(() => {
	handlerInternalFetch.mockReset();
});

describe("sendAuthAfterHook", () => {
	it("delivers the event right away and keeps nothing once it is delivered", async () => {
		handlerInternalFetch.mockResolvedValueOnce(
			Response.json({ success: true }),
		);
		const event = hookEvent();
		await sendAuthAfterHook(target(), "afterSignIn", event);
		const [host, path, init] = handlerInternalFetch.mock.calls[0] as [
			string,
			string,
			RequestInit,
		];
		expect(host).toBe("app.example.com");
		expect(path).toBe("/_ploy/auth-hook");
		expect(init.headers).toMatchObject({
			"X-Ploy-Auth-Hook": "afterSignIn",
			"X-Ploy-Host": "app.example.com",
			"X-Ploy-Project-Id": projectId,
			"X-Ploy-Deployment-Id": "deployment",
		});
		expect(sentEvents()).toEqual([event]);
		expect(await stored(event.id)).toBeUndefined();
	});

	it("keeps a failed event and retries it later under the same event id", async () => {
		handlerInternalFetch.mockResolvedValueOnce(
			Response.json({ success: false, error: "CRM is down" }, { status: 500 }),
		);
		const event = hookEvent();
		await sendAuthAfterHook(target(), "afterSignUp", event);
		const row = await stored(event.id);
		expect(row).toMatchObject({
			attempts: 1,
			error: "CRM is down",
			failedAt: null,
		});
		expect(row?.nextAttemptAt?.getTime()).toBeGreaterThan(
			Date.now() + AUTH_HOOK_DELIVERY_RETRY_DELAYS_MS[0] - 5000,
		);

		await processAuthHookDeliveries();
		expect(handlerInternalFetch).toHaveBeenCalledTimes(1);

		handlerInternalFetch.mockResolvedValueOnce(
			Response.json({ success: true }),
		);
		await makeDue(event.id);
		await processAuthHookDeliveries();
		expect(sentEvents()).toEqual([event, event]);
		expect(await stored(event.id)).toBeUndefined();
	});

	it("survives a deployment that cannot be reached at all", async () => {
		handlerInternalFetch.mockRejectedValueOnce(
			new Error("connect ECONNREFUSED"),
		);
		const event = hookEvent();
		await sendAuthAfterHook(target(), "afterSignOut", event);
		expect((await stored(event.id))?.error).toContain("ECONNREFUSED");
	});
});

describe("processAuthHookDeliveries", () => {
	it("gives up after the last retry and deletes the failed event after a week", async () => {
		handlerInternalFetch.mockResolvedValue(
			new Response("down", { status: 503 }),
		);
		const event = hookEvent();
		await sendAuthAfterHook(target(), "afterSignIn", event);
		await makeDue(event.id, {
			attempts: AUTH_HOOK_DELIVERY_RETRY_DELAYS_MS.length,
		});
		await processAuthHookDeliveries();
		const failed = await stored(event.id);
		expect(failed).toMatchObject({
			attempts: AUTH_HOOK_DELIVERY_RETRY_DELAYS_MS.length + 1,
			nextAttemptAt: null,
		});
		expect(failed?.failedAt).toBeInstanceOf(Date);

		await db
			.update(tables.authHookDelivery)
			.set({ failedAt: new Date(Date.now() - 8 * 24 * 60 * 60 * 1000) })
			.where(eq(tables.authHookDelivery.id, event.id));
		await processAuthHookDeliveries();
		expect(await stored(event.id)).toBeUndefined();
	});

	it("drops due events of a project that turned hooks off", async () => {
		handlerInternalFetch.mockResolvedValueOnce(
			new Response("down", { status: 503 }),
		);
		const event = hookEvent();
		await sendAuthAfterHook(target(hooksOffProjectId), "afterSignIn", event);
		await makeDue(event.id);
		await processAuthHookDeliveries();
		expect(handlerInternalFetch).toHaveBeenCalledTimes(1);
		expect(await stored(event.id)).toBeUndefined();
	});
});

describe("deploymentAuthHookCall", () => {
	it("canonicalizes a bare deployment slug", async () => {
		vi.stubEnv("CUSTOM_DOMAIN", "apps.example.test");
		handlerInternalFetch.mockResolvedValueOnce(
			Response.json({ success: true }),
		);
		try {
			await deploymentAuthHookCall({
				projectId: "project",
				deploymentId: "deployment",
				host: "my-project",
			})("beforeSignIn", {}, new AbortController().signal);
			expect(handlerInternalFetch).toHaveBeenCalledWith(
				"my-project.apps.example.test",
				"/_ploy/auth-hook",
				expect.objectContaining({
					headers: expect.objectContaining({
						"X-Ploy-Host": "my-project.apps.example.test",
					}),
				}),
			);
		} finally {
			vi.unstubAllEnvs();
		}
	});
});
