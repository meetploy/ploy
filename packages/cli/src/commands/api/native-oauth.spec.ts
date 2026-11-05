import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createNativeOauthCommand } from "./native-oauth.js";

const mock = vi.hoisted(() => ({
	GET: vi.fn(),
	POST: vi.fn(),
	PATCH: vi.fn(),
	DELETE: vi.fn(),
}));
vi.mock("@/lib/api-client.js", () => ({
	getApiClient: vi.fn(async () => mock),
	ApiClientError: class extends Error {
		public constructor(
			message: string,
			public status: number,
		) {
			super(message);
		}
	},
}));
const root = "/orgs/{orgId}/oauth/native/clients";
const item = `${root}/{clientId}`;
const id = "org_org1_desktop";
let output: ReturnType<typeof vi.spyOn>;
const originalExit = process.exitCode;
function run(args: string[]) {
	return createNativeOauthCommand()
		.exitOverride()
		.parseAsync(["client", ...args], { from: "user" });
}
function ok(data: unknown) {
	return { data, response: new Response(null, { status: 200 }) };
}
beforeEach(() => {
	vi.clearAllMocks();
	process.exitCode = undefined;
	output = vi.spyOn(console, "log").mockImplementation(() => {});
	vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
	vi.restoreAllMocks();
	process.exitCode = originalExit;
});

describe("native OAuth client CLI", () => {
	it("lists only explicit organization registrations with JSON output", async () => {
		mock.GET.mockResolvedValue(ok({ clients: [] }));
		await run(["list", "--org", "org1", "--json"]);
		expect(mock.GET).toHaveBeenCalledWith(root, {
			params: { path: { orgId: "org1" } },
		});
		expect(JSON.parse(String(output.mock.calls[0][0]))).toEqual({
			clients: [],
		});
	});
	it("creates a private client without caller-selected audience or configuration mutation", async () => {
		mock.POST.mockResolvedValue(ok({ client: { clientId: id } }));
		await run([
			"create",
			"--org",
			"org1",
			"--name",
			"desktop",
			"--redirect-uri",
			"http://127.0.0.1/callback",
			"--scope",
			"openid",
			"profile",
			"phantom",
			"--json",
		]);
		expect(mock.POST).toHaveBeenCalledWith(root, {
			params: { path: { orgId: "org1" } },
			body: {
				name: "desktop",
				redirectUris: ["http://127.0.0.1/callback"],
				scopes: ["openid", "profile", "phantom"],
			},
		});
	});
	it("gets the exact immutable client ID", async () => {
		mock.GET.mockResolvedValue(ok({ client: { clientId: id } }));
		await run(["get", id, "--org", "org1"]);
		expect(mock.GET).toHaveBeenCalledWith(item, {
			params: { path: { orgId: "org1", clientId: id } },
		});
	});
	it.each(["true", "false"])(
		"changes public login explicitly to %s with client confirmation",
		async (value) => {
			mock.PATCH.mockResolvedValue(ok({ client: { clientId: id } }));
			await run([
				"update",
				id,
				"--org",
				"org1",
				"--confirm",
				id,
				"--public-login",
				value,
			]);
			expect(mock.PATCH).toHaveBeenCalledWith(item, {
				params: { path: { orgId: "org1", clientId: id } },
				body: { confirm: id, allowPublicLogin: value === "true" },
			});
		},
	);
	it("rejects confirmation mismatch locally without any API operation", async () => {
		await run(["revoke", id, "--org", "org1", "--confirm", "other"]);
		expect(process.exitCode).toBe(1);
		expect(mock.POST).not.toHaveBeenCalled();
	});
	it("requires DELETE confirmation and sends it only when explicitly provided", async () => {
		await expect(
			run(["delete", id, "--org", "org1", "--confirm", id]),
		).rejects.toThrow();
		expect(mock.DELETE).not.toHaveBeenCalled();
		mock.DELETE.mockResolvedValue(ok({ deleted: true }));
		await run([
			"delete",
			id,
			"--org",
			"org1",
			"--confirm",
			id,
			"--confirmation",
			"DELETE",
		]);
		expect(mock.DELETE).toHaveBeenCalledWith(item, {
			params: { path: { orgId: "org1", clientId: id } },
			body: { confirm: id, confirmation: "DELETE" },
		});
	});
	it("revokes all grants via the dedicated confirmed API", async () => {
		mock.POST.mockResolvedValue(ok({ client: { clientId: id, revision: 2 } }));
		await run(["revoke", id, "--org", "org1", "--confirm", id, "--json"]);
		expect(mock.POST).toHaveBeenCalledWith(`${item}/revoke`, {
			params: { path: { orgId: "org1", clientId: id } },
			body: { confirm: id },
		});
	});
	it("does not send a no-op update", async () => {
		await run(["update", id, "--org", "org1", "--confirm", id]);
		expect(process.exitCode).toBe(1);
		expect(mock.PATCH).not.toHaveBeenCalled();
	});
	it("surfaces owner/admin rejection without pretending setup succeeded", async () => {
		mock.GET.mockResolvedValue({
			error: { message: "Owner or admin required" },
			response: new Response(null, { status: 403 }),
		});
		await run(["list", "--org", "org1"]);
		expect(process.exitCode).toBe(1);
		expect(console.error).toHaveBeenCalledWith(
			"Error: Owner or admin required",
		);
	});
});
