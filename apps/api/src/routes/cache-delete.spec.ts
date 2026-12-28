import { OpenAPIHono } from "@hono/zod-openapi";
import {
	afterAll,
	beforeAll,
	beforeEach,
	describe,
	expect,
	test,
	vi,
} from "vitest";

import {
	db,
	inArray,
	OrganizationRole,
	ProjectStatus,
	tables,
} from "@meetploy/db";
import { REMOVE_CACHE_ENTRIES_SCRIPT } from "@meetploy/shared";

import cacheRoutes from "./cache.js";

import type { ServerTypes } from "@/vars.js";
import type * as CachePackage from "@meetploy/cache";

const mocks = vi.hoisted(() => ({
	scanStream: vi.fn(),
	eval: vi.fn(),
}));

vi.mock("@meetploy/cache", async (importOriginal) => {
	const original = await importOriginal<typeof CachePackage>();
	return {
		...original,
		redisClient: { scanStream: mocks.scanStream, eval: mocks.eval },
	};
});

const testApp = new OpenAPIHono<ServerTypes>();

testApp.use("/*", async (c, next) => {
	const userId = c.req.header("x-test-user-id");
	if (!userId) {
		throw new Error("Missing test user id");
	}
	c.set("user", {
		id: userId,
		name: "Cache delete test user",
		email: `${userId}@example.com`,
		emailVerified: true,
		createdAt: new Date(),
		updatedAt: new Date(),
		image: null,
	});
	c.set("session", null);
	await next();
});
testApp.route("/orgs", cacheRoutes);

function scanBatches(...batches: string[][]) {
	return (async function* () {
		for (const batch of batches) {
			yield batch;
		}
	})();
}

describe("DELETE /orgs/org/{orgId}/caches/{cacheId}", () => {
	const key = crypto.randomUUID();
	let ownerId: string;
	let adminId: string;
	let developerId: string;
	let organizationId: string;
	let otherOrganizationId: string;
	let activeProjectId: string;
	let deletedProjectId: string;
	const userIds: string[] = [];

	const remove = (userId: string, cacheId: string, body: unknown) =>
		testApp.request(`/orgs/org/${organizationId}/caches/${cacheId}`, {
			method: "DELETE",
			headers: { "x-test-user-id": userId, "Content-Type": "application/json" },
			body: JSON.stringify(body),
		});

	async function createCache(name: string, orgId = organizationId) {
		const [cache] = await db
			.insert(tables.cache)
			.values({ name: `${name}_${key}`, organizationId: orgId })
			.returning();
		return cache;
	}

	async function cacheExists(cacheId: string) {
		const cache = await db.query.cache.findFirst({ where: { id: cacheId } });
		return cache !== undefined;
	}

	beforeAll(async () => {
		const users = await db
			.insert(tables.user)
			.values([
				{ email: `cache-delete-owner-${key}@example.com` },
				{ email: `cache-delete-admin-${key}@example.com` },
				{ email: `cache-delete-dev-${key}@example.com` },
			])
			.returning();
		[ownerId, adminId, developerId] = users.map((user) => user.id);
		userIds.push(...users.map((user) => user.id));

		const [org, other] = await db
			.insert(tables.organization)
			.values([
				{ name: `Cache delete ${key}` },
				{ name: `Cache delete other ${key}` },
			])
			.returning();
		organizationId = org.id;
		otherOrganizationId = other.id;
		await db.insert(tables.userOrganization).values([
			{ userId: ownerId, organizationId, role: OrganizationRole.OWNER },
			{ userId: adminId, organizationId, role: OrganizationRole.ADMIN },
			{ userId: developerId, organizationId, role: OrganizationRole.DEVELOPER },
		]);

		const [active, deleted] = await db
			.insert(tables.project)
			.values([
				{
					name: `Active ${key}`,
					organizationId,
					deploymentUrl: `cache-delete-active-${key}`,
				},
				{
					name: `Deleted ${key}`,
					organizationId,
					deploymentUrl: `cache-delete-deleted-${key}`,
					status: ProjectStatus.DELETED,
				},
			])
			.returning();
		activeProjectId = active.id;
		deletedProjectId = deleted.id;
	});

	beforeEach(() => {
		mocks.scanStream.mockReset();
		mocks.scanStream.mockImplementation(() => scanBatches());
		mocks.eval.mockReset();
		mocks.eval.mockImplementation((_script: string, count: number) =>
			Promise.resolve(count),
		);
	});

	afterAll(async () => {
		await db
			.delete(tables.organization)
			.where(
				inArray(tables.organization.id, [organizationId, otherOrganizationId]),
			);
		await db.delete(tables.user).where(inArray(tables.user.id, userIds));
	});

	test("lets an admin purge the entries and delete the row", async () => {
		const cache = await createCache("unbound");
		mocks.scanStream.mockImplementation(() =>
			scanBatches(
				[
					`${organizationId}:${cache.name}:a`,
					`${organizationId}:${cache.name}:b`,
				],
				[],
			),
		);

		const response = await remove(adminId, cache.id, { confirm: "DELETE" });

		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({
			message: "Cache deleted",
			id: cache.id,
			name: cache.name,
		});
		expect(mocks.scanStream).toHaveBeenCalledWith({
			match: `${organizationId}:${cache.name}:*`,
			count: 1000,
		});
		expect(mocks.eval).toHaveBeenCalledTimes(1);
		expect(mocks.eval).toHaveBeenCalledWith(
			REMOVE_CACHE_ENTRIES_SCRIPT,
			2,
			`${organizationId}:${cache.name}:a`,
			`${organizationId}:${cache.name}:b`,
			organizationId,
		);
		expect(await cacheExists(cache.id)).toBe(false);
	});

	test("gives back the bytes of the entries in Redis", async () => {
		const { redisClient } =
			await vi.importActual<typeof CachePackage>("@meetploy/cache");
		mocks.scanStream.mockImplementation((options) =>
			redisClient.scanStream(options as { match: string }),
		);
		mocks.eval.mockImplementation(
			(script: string, count: number, ...args: string[]) =>
				redisClient.eval(script, count, ...args),
		);
		const cache = await createCache("counted");
		const entry = (name: string) => `${organizationId}:${name}`;
		const usage = `cache-usage:${organizationId}`;
		const organizations = "cache-usage:organizations";
		const write = async (key: string, bytes: number) => {
			await redisClient.set(key, "value");
			await redisClient.hset(`${usage}:sizes`, key, bytes);
			await redisClient.zadd(`${usage}:written`, 1, key);
			await redisClient.zadd(`${usage}:expiry`, 1, key);
			await redisClient.zincrby(organizations, bytes, organizationId);
			await redisClient.incrby("cache-usage:total", bytes);
		};
		await write(entry(`${cache.name}:a`), 1000);
		await write(entry(`${cache.name}:b`), 200);
		await write(entry("other:a"), 30);
		const total = Number(await redisClient.get("cache-usage:total"));

		expect(
			(await remove(ownerId, cache.id, { confirm: "DELETE" })).status,
		).toBe(200);

		expect(await redisClient.keys(entry("*"))).toEqual([entry("other:a")]);
		expect(await redisClient.zscore(organizations, organizationId)).toBe("30");
		expect(await redisClient.hgetall(`${usage}:sizes`)).toEqual({
			[entry("other:a")]: "30",
		});
		expect(await redisClient.zcard(`${usage}:written`)).toBe(1);
		expect(await redisClient.zcard(`${usage}:expiry`)).toBe(1);
		expect(Number((await redisClient.get("cache-usage:total")) ?? 0)).toBe(
			total - 1200,
		);

		await redisClient.eval(
			REMOVE_CACHE_ENTRIES_SCRIPT,
			1,
			entry("other:a"),
			organizationId,
		);
		expect(await redisClient.exists(`${usage}:sizes`)).toBe(0);
		redisClient.disconnect();
	});

	test("refuses developers", async () => {
		const cache = await createCache("developer");

		const response = await remove(developerId, cache.id, {
			confirm: "DELETE",
		});

		expect(response.status).toBe(403);
		expect(mocks.scanStream).not.toHaveBeenCalled();
		expect(await cacheExists(cache.id)).toBe(true);
	});

	test("hides caches of other organizations", async () => {
		const cache = await createCache("foreign", otherOrganizationId);

		const response = await remove(ownerId, cache.id, { confirm: "DELETE" });

		expect(response.status).toBe(404);
		expect(mocks.scanStream).not.toHaveBeenCalled();
		expect(await cacheExists(cache.id)).toBe(true);
	});

	test("requires the DELETE confirmation", async () => {
		const cache = await createCache("unconfirmed");

		const response = await remove(ownerId, cache.id, {});

		expect(response.status).toBe(400);
		expect(mocks.scanStream).not.toHaveBeenCalled();
		expect(await cacheExists(cache.id)).toBe(true);
	});

	test("refuses a cache bound to an active project", async () => {
		const cache = await createCache("bound");
		await db.insert(tables.projectCacheBinding).values({
			projectId: activeProjectId,
			cacheId: cache.id,
			bindingName: "CACHE",
		});

		const response = await remove(ownerId, cache.id, { confirm: "DELETE" });

		expect(response.status).toBe(409);
		expect(await response.text()).toContain(
			`Active ${key} (${activeProjectId}) as cache binding CACHE`,
		);
		expect(mocks.scanStream).not.toHaveBeenCalled();
		expect(await cacheExists(cache.id)).toBe(true);
	});

	test("deletes a cache only a deleted project still binds", async () => {
		const cache = await createCache("orphaned");
		await db.insert(tables.projectCacheBinding).values({
			projectId: deletedProjectId,
			cacheId: cache.id,
			bindingName: "CACHE",
		});

		const response = await remove(ownerId, cache.id, { confirm: "DELETE" });

		expect(response.status).toBe(200);
		expect(await cacheExists(cache.id)).toBe(false);
		const bindings = await db.query.projectCacheBinding.findMany({
			where: { cacheId: cache.id },
		});
		expect(bindings).toEqual([]);
	});

	test("keeps the cache when purging fails, then retries", async () => {
		const cache = await createCache("purge_failure");
		mocks.scanStream.mockImplementationOnce(() =>
			(async function* () {
				yield await Promise.reject<string[]>(new Error("Redis down"));
			})(),
		);

		const failed = await remove(ownerId, cache.id, { confirm: "DELETE" });

		expect(failed.status).toBe(502);
		expect(await failed.text()).toContain("retry the delete");
		expect(await cacheExists(cache.id)).toBe(true);

		const retried = await remove(ownerId, cache.id, { confirm: "DELETE" });

		expect(retried.status).toBe(200);
		expect(await cacheExists(cache.id)).toBe(false);
	});
});
