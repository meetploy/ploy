import { DatabaseSync } from "node:sqlite";

import { OpenAPIHono } from "@hono/zod-openapi";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { organizationAuthImport } from "./organization-auth-import.js";
import { authSchemaSql } from "../../../../packages/tools/src/auth/schema.js";

import type { ServerTypes } from "@/vars.js";

const mocks = vi.hoisted(() => ({
	membership: vi.fn(),
	binding: vi.fn(),
	project: vi.fn(),
	post: vi.fn(),
}));
vi.mock("@meetploy/db", () => ({
	db: {
		query: {
			userOrganization: { findFirst: mocks.membership },
			projectAuthBinding: { findFirst: mocks.binding },
			project: { findFirst: mocks.project },
		},
	},
	ProjectStatus: { DELETED: "deleted" },
}));
vi.mock("@/lib/db-service-client.js", () => ({ postToDbService: mocks.post }));
vi.mock("@meetploy/tools/auth", async () => {
	const password = await import(
		"../../../../packages/tools/src/auth/password.js"
	);
	const schema = await import("../../../../packages/tools/src/auth/schema.js");
	const types = await import("../../../../packages/tools/src/auth/types.js");
	return {
		normalizeImportedPasswordHash: password.normalizeImportedPasswordHash,
		PLOY_AUTH_TABLES: schema.PLOY_AUTH_TABLES,
		AUTH_PROVIDER_IDS: types.AUTH_PROVIDER_IDS,
	};
});

const endpoint = "/orgs/org/auth-bindings/binding/users/import";
const user = (id = "source-user", email = "person@example.test") => ({
	id,
	email,
	emailVerified: true,
});
let sqlite: DatabaseSync;
let app: OpenAPIHono<ServerTypes>;
let authenticated: boolean;

function request(body: unknown) {
	return app.request(endpoint, {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			"Content-Length": String(Buffer.byteLength(JSON.stringify(body))),
		},
		body: JSON.stringify(body),
	});
}
function count(table: string) {
	return sqlite.prepare(`SELECT count(*) AS count FROM ${table}`).get()?.count;
}

beforeEach(() => {
	vi.clearAllMocks();
	authenticated = true;
	mocks.membership.mockResolvedValue({ role: "owner" });
	mocks.binding.mockResolvedValue({
		projectId: "project",
		databaseId: "database",
		schemaReady: true,
	});
	mocks.project.mockImplementation(
		async ({ where }: { where: { organizationId: string } }) =>
			where.organizationId === "org" ? { id: "project" } : undefined,
	);
	sqlite = new DatabaseSync(":memory:");
	sqlite.exec(authSchemaSql());
	mocks.post.mockImplementation(
		async (payload: {
			method: string;
			statements: { query: string; params: (string | number | null)[] }[];
		}) => {
			expect(payload.method).toBe("batch");
			sqlite.exec("BEGIN");
			try {
				const results = payload.statements.map((statement) => {
					sqlite.prepare(statement.query).run(...statement.params);
					return { success: true };
				});
				sqlite.exec("COMMIT");
				return Response.json(results);
			} catch (error) {
				sqlite.exec("ROLLBACK");
				return Response.json(
					{
						success: false,
						error: error instanceof Error ? error.message : "Database failure",
					},
					{ status: 500 },
				);
			}
		},
	);
	app = new OpenAPIHono<ServerTypes>();
	app.use("*", async (c, next) => {
		if (authenticated) {
			c.set("user", { id: "admin" } as NonNullable<
				ServerTypes["Variables"]["user"]
			>);
		}
		await next();
	});
	app.route("/orgs", organizationAuthImport);
});
afterEach(() => sqlite.close());

describe("organization auth user import", () => {
	it("requires authentication before parsing the payload", async () => {
		authenticated = false;
		expect((await request({})).status).toBe(401);
		expect(mocks.membership).not.toHaveBeenCalled();
		expect(mocks.post).not.toHaveBeenCalled();
	});
	it.each([undefined, { role: "member" }])(
		"rejects non-managing membership %j",
		async (membership) => {
			mocks.membership.mockResolvedValue(membership);
			expect((await request({ users: [user()] })).status).toBe(403);
			expect(mocks.post).not.toHaveBeenCalled();
		},
	);
	it.each(["owner", "admin"])("allows organization %s", async (role) => {
		mocks.membership.mockResolvedValue({ role });
		expect((await request({ users: [user()] })).status).toBe(200);
		expect(mocks.membership).toHaveBeenCalledWith({
			where: { userId: "admin", organizationId: "org" },
		});
	});
	it("checks the binding project belongs to the requested organization", async () => {
		mocks.project.mockResolvedValue(undefined);
		expect((await request({ users: [user()] })).status).toBe(404);
		expect(mocks.project).toHaveBeenCalledWith({
			where: {
				id: "project",
				organizationId: "org",
				status: { ne: "deleted" },
			},
			columns: { id: true },
		});
		expect(mocks.post).not.toHaveBeenCalled();
	});
	it("rejects unknown bindings and schemas not ready", async () => {
		mocks.binding.mockResolvedValue(undefined);
		expect((await request({ users: [user()] })).status).toBe(404);
		mocks.binding.mockResolvedValue({
			projectId: "project",
			databaseId: "database",
			schemaReady: false,
		});
		expect((await request({ users: [user()] })).status).toBe(409);
		expect(mocks.post).not.toHaveBeenCalled();
	});
	it.each([
		{},
		{ users: [] },
		{ users: Array.from({ length: 101 }, (_, i) => user(String(i))) },
		{ users: [{ ...user(), email: "invalid" }] },
		{ users: [{ ...user(), emailVerified: "true" }] },
		{ users: [{ ...user(), passwordHashFormat: "better-auth" }] },
		{ users: [{ ...user(), sessions: [{ token: "never-import" }] }] },
		{
			users: [
				{
					...user(),
					identities: [{ provider: "unsupported", providerUserId: "x" }],
				},
			],
		},
	])("rejects malformed payload without writing %#", async (body) => {
		expect((await request(body)).status).toBe(400);
		expect(mocks.post).not.toHaveBeenCalled();
	});
	it("bounds the request size", async () => {
		expect(
			(await request({ users: [user()], extra: "x".repeat(512 * 1024) }))
				.status,
		).toBe(413);
		expect(mocks.post).not.toHaveBeenCalled();
	});
	it("validates every hash before writing and never echoes it", async () => {
		const secret = "invalid-secret-password-hash";
		const response = await request({
			users: [
				user(),
				{ ...user("second", "second@example.test"), passwordHash: secret },
			],
		});
		expect(response.status).toBe(400);
		expect(await response.text()).not.toContain(secret);
		expect(mocks.post).not.toHaveBeenCalled();
	});
	it("requires explicit better-auth format and stores its tagged hash", async () => {
		const hash = `${"ab".repeat(16)}:${"cd".repeat(64)}`;
		expect(
			(await request({ users: [{ ...user(), passwordHash: hash }] })).status,
		).toBe(400);
		const response = await request({
			users: [
				{ ...user(), passwordHash: hash, passwordHashFormat: "better-auth" },
			],
		});
		expect(response.status).toBe(200);
		expect(
			sqlite.prepare("SELECT password_hash FROM ploy_users").get()
				?.password_hash,
		).not.toBe(hash);
	});
	it("preserves caller IDs, normalizes emails and binds identities to the imported user", async () => {
		const id = "source-user');--";
		const response = await request({
			users: [
				{
					...user(id, "  Person@Example.test  "),
					identities: [
						{
							provider: "github",
							providerUserId: "upstream-id",
							email: "  Social@Example.test ",
							emailVerified: true,
						},
					],
				},
			],
		});
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({ imported: 1 });
		expect(
			sqlite
				.prepare(
					"SELECT id, email, email_verified, password_hash FROM ploy_users",
				)
				.get(),
		).toMatchObject({
			id,
			email: "person@example.test",
			email_verified: 1,
			password_hash: "",
		});
		expect(
			sqlite
				.prepare(
					"SELECT user_id, provider, provider_user_id, email, email_verified FROM ploy_identities",
				)
				.get(),
		).toMatchObject({
			user_id: id,
			provider: "github",
			provider_user_id: "upstream-id",
			email: "social@example.test",
			email_verified: 1,
		});
		expect(count("ploy_sessions")).toBe(0);
		expect(count("ploy_tokens")).toBe(0);
	});
	it.each([
		{ users: [user(), user("source-user", "other@example.test")] },
		{ users: [user(), user("second", " PERSON@example.test ")] },
		{
			users: ["a", "b"].map((id) => ({
				...user(id, `${id}@example.test`),
				identities: [{ provider: "github", providerUserId: "same" }],
			})),
		},
	])("rejects duplicate batch identifiers before writing %#", async (body) => {
		expect((await request(body)).status).toBe(409);
		expect(mocks.post).not.toHaveBeenCalled();
	});
	it.each(["id", "email"])(
		"never takes over an existing user on %s conflict",
		async (field) => {
			sqlite
				.prepare(
					"INSERT INTO ploy_users (id, email, password_hash) VALUES (?, ?, ?)",
				)
				.run("source-user", "existing@example.test", "original");
			const existing =
				field === "id" ? user() : user("new-id", "existing@example.test");
			const response = await request({
				users: [user("first", "first@example.test"), existing],
			});
			expect(response.status).toBe(409);
			expect(await response.text()).not.toContain("existing@example.test");
			expect(count("ploy_users")).toBe(1);
			expect(
				sqlite.prepare("SELECT password_hash FROM ploy_users").get()
					?.password_hash,
			).toBe("original");
		},
	);
	it("rolls back a full multi-statement batch on provider conflict", async () => {
		sqlite
			.prepare("INSERT INTO ploy_users (id, email) VALUES (?, ?)")
			.run("existing", "existing@example.test");
		sqlite
			.prepare(
				"INSERT INTO ploy_identities (id, user_id, provider, provider_user_id) VALUES (?, ?, ?, ?)",
			)
			.run("existing-identity", "existing", "github", "taken");
		const users = Array.from({ length: 100 }, (_, i) => ({
			...user(`user-${i}`, `u${i}@example.test`),
			identities: [
				{ provider: "github", providerUserId: i === 99 ? "taken" : `p${i}` },
			],
		}));
		expect((await request({ users })).status).toBe(409);
		expect(count("ploy_users")).toBe(1);
		expect(count("ploy_identities")).toBe(1);
		expect(mocks.post).toHaveBeenCalledTimes(1);
		const payload = mocks.post.mock.calls[0][0] as {
			statements: { params: unknown[] }[];
		};
		expect(payload.statements.length).toBeLessThanOrEqual(100);
		expect(
			payload.statements.every((statement) => statement.params.length <= 100),
		).toBe(true);
	});
	it("sanitizes backend errors and transport failures", async () => {
		mocks.post.mockResolvedValue(
			Response.json(
				{ success: false, error: "private-backend-details" },
				{ status: 500 },
			),
		);
		let response = await request({ users: [user()] });
		expect(response.status).toBe(503);
		expect(await response.text()).not.toContain("private-backend-details");
		mocks.post.mockRejectedValue(new Error("private-transport-details"));
		response = await request({ users: [user()] });
		expect(response.status).toBe(503);
		expect(await response.text()).not.toContain("private-transport-details");
	});
});
