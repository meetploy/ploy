import { randomBytes } from "node:crypto";

import { OpenAPIHono } from "@hono/zod-openapi";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { sql } from "@meetploy/db";

import { organizationAuthProviderImport } from "./organization-auth-provider-import.js";
import {
	encryptSecret,
	secretEncryptionContexts,
	environmentVariable,
	projectAuthProvider,
} from "../../../../packages/db/src/schema.js";

import type { ServerTypes } from "@/vars.js";
import type * as DbModule from "@meetploy/db";

const mocks = vi.hoisted(() => ({
	membership: vi.fn(),
	binding: vi.fn(),
	project: vi.fn(),
	env: vi.fn(),
	insert: vi.fn(),
	values: vi.fn(),
	conflict: vi.fn(),
	returning: vi.fn(),
}));
vi.mock("@meetploy/db", async () => {
	const schema = await import("../../../../packages/db/src/schema.js");
	const actual = await vi.importActual<typeof DbModule>("@meetploy/db");
	return {
		AuthProvider: schema.AuthProvider,
		ProjectStatus: schema.ProjectStatus,
		sql: actual.sql,
		tables: { projectAuthProvider: schema.projectAuthProvider },
		db: {
			query: {
				userOrganization: { findFirst: mocks.membership },
				projectAuthBinding: { findFirst: mocks.binding },
				project: { findFirst: mocks.project },
				environmentVariable: { findMany: mocks.env },
			},
			insert: mocks.insert,
		},
	};
});

const endpoint = "/orgs/org/auth-bindings/binding/providers/google/import-env";
const payload = {
	clientIdKey: "GOOGLE_CLIENT_ID",
	clientSecretKey: "GOOGLE_CLIENT_SECRET",
};
const clientId = "private-client-id";
const secret = "private-client-secret";
let app: OpenAPIHono<ServerTypes>;
let authenticated: boolean;
const originalKey = process.env.ENCRYPTION_KEY;
function request(body: unknown = payload, path = endpoint) {
	return app.request(path, {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			"Content-Length": String(Buffer.byteLength(JSON.stringify(body))),
		},
		body: JSON.stringify(body),
	});
}

beforeEach(() => {
	vi.clearAllMocks();
	process.env.ENCRYPTION_KEY = randomBytes(32).toString("base64");
	authenticated = true;
	mocks.membership.mockResolvedValue({ role: "owner" });
	mocks.binding.mockResolvedValue({
		projectId: "project",
		schemaReady: true,
		providers: [],
		passwordEnabled: true,
	});
	mocks.project.mockResolvedValue({ id: "project" });
	mocks.env.mockResolvedValue([
		{ key: payload.clientIdKey, value: clientId },
		{ key: payload.clientSecretKey, value: secret },
	]);
	mocks.insert.mockReturnValue({ values: mocks.values });
	mocks.values.mockReturnValue({ onConflictDoUpdate: mocks.conflict });
	mocks.conflict.mockReturnValue({ returning: mocks.returning });
	mocks.returning.mockResolvedValue([{ id: "provider-row" }]);
	app = new OpenAPIHono<ServerTypes>();
	app.use("*", async (c, next) => {
		if (authenticated) {
			c.set("user", { id: "operator" } as NonNullable<
				ServerTypes["Variables"]["user"]
			>);
		}
		await next();
	});
	app.route("/orgs", organizationAuthProviderImport);
});
afterEach(() => {
	if (originalKey === undefined) {
		delete process.env.ENCRYPTION_KEY;
	} else {
		process.env.ENCRYPTION_KEY = originalKey;
	}
});

describe("organization provider env import", () => {
	it("authenticates before payload validation", async () => {
		authenticated = false;
		expect((await request({})).status).toBe(401);
		expect(mocks.membership).not.toHaveBeenCalled();
	});
	it.each([undefined, { role: "member" }, { role: "viewer" }])(
		"rejects non-managers %j",
		async (membership) => {
			mocks.membership.mockResolvedValue(membership);
			expect((await request()).status).toBe(403);
			expect(mocks.binding).not.toHaveBeenCalled();
			expect(mocks.env).not.toHaveBeenCalled();
			expect(mocks.insert).not.toHaveBeenCalled();
		},
	);
	it.each(["owner", "admin"])(
		"allows %s, scopes org/binding/project, and never reads credentials back",
		async (role) => {
			mocks.membership.mockResolvedValue({ role });
			const response = await request();
			expect(response.status).toBe(200);
			expect(await response.json()).toEqual({
				provider: "google",
				enabled: false,
				hasClientSecret: true,
			});
			expect(mocks.membership).toHaveBeenCalledWith({
				where: { userId: "operator", organizationId: "org" },
			});
			expect(mocks.binding).toHaveBeenCalledWith({
				where: { id: "binding" },
				columns: {
					projectId: true,
					schemaReady: true,
					passwordEnabled: true,
					passkeyEnabled: true,
					magicLinkEnabled: true,
					emailCodeEnabled: true,
				},
				with: { providers: { columns: { provider: true, enabled: true } } },
			});
			expect(mocks.project).toHaveBeenCalledWith({
				where: {
					id: "project",
					organizationId: "org",
					status: { ne: "deleted" },
				},
				columns: { id: true },
			});
			expect(mocks.env).toHaveBeenCalledWith({
				where: {
					projectId: { eq: "project" },
					key: { in: [payload.clientIdKey, payload.clientSecretKey] },
				},
				columns: { key: true, value: true },
			});
			expect(mocks.values).toHaveBeenCalledWith({
				authBindingId: "binding",
				provider: "google",
				enabled: false,
				clientId,
				clientSecret: secret,
			});
			expect(mocks.returning).toHaveBeenCalledWith({
				id: projectAuthProvider.id,
			});
		},
	);
	it("supports github and explicit enabling", async () => {
		const github = {
			clientIdKey: "GITHUB_CLIENT_ID",
			clientSecretKey: "GITHUB_CLIENT_SECRET",
		};
		mocks.env.mockResolvedValue([
			{ key: github.clientIdKey, value: clientId },
			{ key: github.clientSecretKey, value: secret },
		]);
		const response = await request(
			{ ...github, enabled: true },
			endpoint.replace("google/", "github/"),
		);
		expect(await response.json()).toEqual({
			provider: "github",
			enabled: true,
			hasClientSecret: true,
		});
	});
	it("does not disable the last enabled sign-in method on overwrite", async () => {
		mocks.binding.mockResolvedValue({
			projectId: "project",
			schemaReady: true,
			providers: [{ provider: "google", enabled: true }],
		});
		expect((await request({ ...payload, overwrite: true })).status).toBe(400);
		expect(mocks.env).not.toHaveBeenCalled();
		expect(mocks.insert).not.toHaveBeenCalled();
		mocks.returning.mockResolvedValue([]);
		expect((await request()).status).toBe(409);
	});
	it.each([
		"passwordEnabled",
		"passkeyEnabled",
		"magicLinkEnabled",
		"emailCodeEnabled",
		"provider",
	])("allows disabling with alternate method %s", async (method) => {
		mocks.binding.mockResolvedValue({
			projectId: "project",
			schemaReady: true,
			providers: [
				{ provider: "google", enabled: true },
				{ provider: "github", enabled: method === "provider" },
			],
			[method]: true,
		});
		expect((await request({ ...payload, overwrite: true })).status).toBe(200);
	});
	it.each(["binding", "project", "schema"])(
		"blocks invalid %s before reading env",
		async (source) => {
			if (source === "binding") {
				mocks.binding.mockResolvedValue(undefined);
			}
			if (source === "project") {
				mocks.project.mockResolvedValue(undefined);
			}
			if (source === "schema") {
				mocks.binding.mockResolvedValue({
					projectId: "project",
					schemaReady: false,
				});
			}
			expect((await request()).status).toBe(source === "schema" ? 409 : 404);
			expect(mocks.env).not.toHaveBeenCalled();
			expect(mocks.insert).not.toHaveBeenCalled();
		},
	);
	it.each([
		{},
		{ ...payload, projectId: "other" },
		{ ...payload, environment: "preview" },
		{ ...payload, clientIdKey: "" },
		{ ...payload, clientSecretKey: "X".repeat(256) },
		{ ...payload, clientSecretKey: "SECRET\n" },
		{ ...payload, enabled: "true" },
		{ ...payload, overwrite: "true" },
		{ ...payload, clientSecret: secret },
	])("rejects strict/bounded payload %j", async (body) => {
		const response = await request(body);
		expect(response.status).toBe(400);
		expect(await response.text()).toBe(
			'{"message":"Invalid provider import payload"}',
		);
		expect(mocks.env).not.toHaveBeenCalled();
	});
	it("rejects oversized bodies before env access", async () => {
		expect(
			(await request({ ...payload, padding: "X".repeat(4096) })).status,
		).toBe(413);
		expect(mocks.env).not.toHaveBeenCalled();
		expect(mocks.insert).not.toHaveBeenCalled();
	});
	it("rejects unsupported providers", async () => {
		expect(
			(await request(payload, endpoint.replace("google/", "apple/"))).status,
		).toBe(400);
		expect(mocks.env).not.toHaveBeenCalled();
	});
	it.each([undefined, "", " \n\t"])(
		"rejects missing/empty values %j",
		async (value) => {
			mocks.env.mockResolvedValue(
				value === undefined
					? []
					: [
							{ key: payload.clientIdKey, value: clientId },
							{ key: payload.clientSecretKey, value },
						],
			);
			expect((await request()).status).toBe(400);
			expect(mocks.insert).not.toHaveBeenCalled();
		},
	);
	it("rejects ambiguous duplicate environment keys", async () => {
		mocks.env.mockResolvedValue([
			{ key: payload.clientIdKey, value: "stale" },
			{ key: payload.clientIdKey, value: clientId },
			{ key: payload.clientSecretKey, value: secret },
		]);
		expect((await request()).status).toBe(400);
		expect(mocks.insert).not.toHaveBeenCalled();
	});
	it("atomically guards either configured credential unless overwrite is explicit", async () => {
		mocks.returning.mockResolvedValue([]);
		expect((await request()).status).toBe(409);
		const guard = mocks.conflict.mock.calls[0]?.[0];
		expect(guard.target).toEqual([
			projectAuthProvider.authBindingId,
			projectAuthProvider.provider,
		]);
		expect(guard.setWhere).toEqual(sql`false`);
		mocks.returning.mockResolvedValue([{ id: "existing" }]);
		expect((await request({ ...payload, overwrite: true })).status).toBe(200);
		expect(mocks.conflict.mock.calls[1]?.[0].setWhere).toBeUndefined();
	});
	it("decrypts env and re-encrypts in the provider column context", async () => {
		const encryptedEnv = encryptSecret(
			secret,
			secretEncryptionContexts.environmentVariableValue,
		);
		const decrypted =
			environmentVariable.value.mapFromDriverValue(encryptedEnv);
		mocks.env.mockResolvedValue([
			{ key: payload.clientIdKey, value: clientId },
			{ key: payload.clientSecretKey, value: decrypted },
		]);
		expect((await request()).status).toBe(200);
		const stored = projectAuthProvider.clientSecret.mapToDriverValue(
			mocks.values.mock.calls[0]?.[0].clientSecret,
		);
		expect(stored).toMatch(/^ploy:v1:/);
		expect(stored).not.toBe(encryptedEnv);
		expect(projectAuthProvider.clientSecret.mapFromDriverValue(stored)).toBe(
			secret,
		);
		expect(() =>
			environmentVariable.value.mapFromDriverValue(stored),
		).toThrow();
	});
	it.each(["read", "write"])(
		"redacts %s errors without logging credential parameters",
		async (step) => {
			const log = vi
				.spyOn(console, "error")
				.mockImplementation(() => undefined);
			try {
				if (step === "read") {
					mocks.env.mockRejectedValue(new Error(secret));
				} else {
					mocks.returning.mockRejectedValue(new Error(secret));
				}
				const response = await request();
				expect(response.status).toBe(503);
				expect(await response.text()).toBe(
					"Provider credential import unavailable",
				);
				expect(log).not.toHaveBeenCalled();
			} finally {
				log.mockRestore();
			}
		},
	);
});

describe("provider credential source restrictions", () => {
	it.each([
		{ ...payload, clientIdKey: "DATABASE_PASSWORD" },
		{ ...payload, clientIdKey: "GOOGLE_CLIENT_SECRET" },
		{ ...payload, clientSecretKey: "DATABASE_PASSWORD" },
		{
			clientIdKey: "GITHUB_CLIENT_ID",
			clientSecretKey: "GITHUB_CLIENT_SECRET",
		},
	])(
		"never copies an unrelated secret into a publicly readable provider field",
		async (body) => {
			mocks.env.mockResolvedValue([
				{ key: body.clientIdKey, value: secret },
				{ key: body.clientSecretKey, value: "another-secret" },
			]);
			expect((await request(body)).status).toBe(400);
			expect(mocks.env).not.toHaveBeenCalled();
			expect(mocks.insert).not.toHaveBeenCalled();
		},
	);
});
