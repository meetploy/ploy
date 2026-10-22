import { DatabaseSync, type SQLInputValue } from "node:sqlite";

import { OpenAPIHono } from "@hono/zod-openapi";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { authRoutes } from "./index.js";

const { sqlite, findDeployment, findBinding } = vi.hoisted(() => ({
	sqlite: { db: null as DatabaseSync | null },
	findDeployment: vi.fn(),
	findBinding: vi.fn(),
}));

vi.mock("@/services/db.js", () => ({
	dbService: {
		query: (_id: string, sql: string, params: unknown[] = []) =>
			Promise.resolve(
				sqlite.db!.prepare(sql).all(...(params as SQLInputValue[])),
			),
		execute: (_id: string, sql: string, params: unknown[] = []) => {
			sqlite.db!.prepare(sql).run(...(params as SQLInputValue[]));
			return Promise.resolve();
		},
		exec: (_id: string, sql: string) => {
			sqlite.db!.exec(sql);
			return Promise.resolve();
		},
	},
}));

vi.mock("@/redis.js", () => ({
	redisClient: {
		multi: () => ({
			set() {
				return this;
			},
			incr() {
				return this;
			},
			ttl() {
				return this;
			},
			exec: () =>
				Promise.resolve([
					[null, "OK"],
					[null, 1],
					[null, 300],
				]),
		}),
	},
}));

vi.mock("@meetploy/db", async (importOriginal) => {
	const actual = await importOriginal<object>();
	return {
		...actual,
		db: {
			query: {
				deployment: { findFirst: findDeployment },
				projectAuthBinding: { findFirst: findBinding },
			},
		},
	};
});

const app = new OpenAPIHono();
app.route("/runtime/:projectId/:deploymentId/auth", authRoutes);

function binding(overrides: Record<string, unknown> = {}) {
	return {
		databaseId: "db_1",
		jwtSecret: "secret",
		passwordEnabled: true,
		passkeyEnabled: false,
		allowSignups: true,
		requireName: false,
		sessionExpiry: 3600,
		providers: [
			{
				provider: "github",
				enabled: true,
				clientId: "gh-id",
				clientSecret: "gh-secret",
				teamId: null,
				keyId: null,
			},
			{
				provider: "google",
				enabled: false,
				clientId: "g-id",
				clientSecret: "g-secret",
				teamId: null,
				keyId: null,
			},
		],
		...overrides,
	};
}

describe("deployment auth runtime", () => {
	beforeEach(() => {
		sqlite.db = new DatabaseSync(":memory:");
		findDeployment.mockResolvedValue({
			id: "dep_1",
			project: { organizationId: "org_1", name: "Shop" },
		});
		findBinding.mockResolvedValue(
			binding({ databaseId: `db_${Math.random().toString(36).slice(2)}` }),
		);
	});

	it("serves only the enabled methods for the project", async () => {
		const res = await app.request("/runtime/proj_1/dep_1/auth/config");
		expect(await res.json()).toEqual({
			password: true,
			passkey: false,
			allowSignups: true,
			requireName: false,
			providers: [{ id: "github", name: "GitHub" }],
		});
		expect(findBinding).toHaveBeenCalledWith(
			expect.objectContaining({ where: { projectId: "proj_1" } }),
		);
	});

	it("starts OAuth on the public origin the handler forwarded", async () => {
		const res = await app.request("/runtime/proj_1/dep_1/auth/oauth/github", {
			headers: { "X-Ploy-Public-Origin": "https://shop.example.com" },
		});
		expect(res.status).toBe(302);
		const location = new URL(res.headers.get("Location")!);
		expect(location.searchParams.get("redirect_uri")).toBe(
			"https://shop.example.com/_ploy/auth/callback/github",
		);
		expect(res.headers.get("Set-Cookie")).toContain("Secure");
	});

	it("creates users in the bound database with the configured session lifetime", async () => {
		const res = await app.request("/runtime/proj_1/dep_1/auth/signup", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ email: "a@example.com", password: "password123" }),
		});
		expect(res.status).toBe(200);
		expect(res.headers.get("Set-Cookie")).toContain("Max-Age=3600");
		expect(sqlite.db!.prepare("SELECT email FROM ploy_users").all()).toEqual([
			{ email: "a@example.com" },
		]);
	});

	it("rejects password sign-in when the project disabled it", async () => {
		findBinding.mockResolvedValue(binding({ passwordEnabled: false }));
		const res = await app.request("/runtime/proj_1/dep_1/auth/signin", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ email: "a@example.com", password: "password123" }),
		});
		expect(res.status).toBe(403);
	});
});
