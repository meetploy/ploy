import { beforeEach, describe, expect, test, vi } from "vitest";

import {
	createPrivateProfileCommand,
	privateProfileOutput,
	readPrivateProfileStdin,
	runPrivateProfile,
} from "./private-profile.js";

import type * as ApiClientModule from "@/lib/api-client.js";

const mocks = vi.hoisted(() => ({
	client: vi.fn(),
	post: vi.fn(),
	get: vi.fn(),
}));
vi.mock("@/lib/api-client.js", async (original) => ({
	...(await original<typeof ApiClientModule>()),
	getApiClient: mocks.client,
}));
beforeEach(() => {
	vi.clearAllMocks();
	mocks.client.mockResolvedValue({ POST: mocks.post, GET: mocks.get });
	const result = {
		response: new Response(null, { status: 200 }),
		data: {
			profileId: "profile",
			leaseId: "lease",
			scopeHash: "a".repeat(64),
			files: [{ name: "auth.json", contentBase64: "dummy-secret" }],
			content: "dummy-secret",
			ciphertext: "dummy-secret",
		},
	};
	mocks.post.mockResolvedValue(result);
	mocks.get.mockResolvedValue(result);
});
function privateProfileCliTests() {
	test("registers metadata, private stdin, lease and all-lease revoke without raw profile flags", () => {
		const root = createPrivateProfileCommand();
		expect(root.commands.map((c) => c.name())).toEqual([
			"provision",
			"metadata",
			"lease",
			"lease-launch",
			"lease-stop",
			"lease-metadata",
			"revoke",
			"capabilities",
			"proof",
			"proof-metadata",
		]);
		for (const command of root.commands) {
			expect(command.options.map((o) => o.long)).not.toContain("--content");
		}
	});
	test("provision consumes only bounded private stdin and pins organization", async () => {
		const stdin = vi.fn().mockResolvedValue({
			ownerId: "owner",
			files: [{ name: "auth.json", contentBase64: "dummy-secret" }],
		});
		const result = await runPrivateProfile(
			"provision",
			"project",
			undefined,
			{ org: "org", stdin: true },
			stdin,
		);
		expect(stdin).toHaveBeenCalledOnce();
		expect(mocks.post).toHaveBeenCalledWith(
			"/projects/{projectId}/private-profiles",
			expect.objectContaining({
				body: {
					organizationId: "org",
					ownerId: "owner",
					files: [{ name: "auth.json", contentBase64: "dummy-secret" }],
				},
			}),
		);
		expect(JSON.stringify(result)).not.toContain("dummy-secret");
	});
	test("refuses missing private stdin before authentication", async () => {
		await expect(
			runPrivateProfile("provision", "project", undefined, { org: "org" }),
		).rejects.toThrow("--stdin");
		expect(mocks.client).not.toHaveBeenCalled();
	});
	test("cannot override pinned organization through stdin", async () => {
		await expect(
			runPrivateProfile(
				"provision",
				"project",
				undefined,
				{ org: "org", stdin: true },
				async () => ({ organizationId: "other" }),
			),
		).rejects.toThrow("PROFILE_INVALID");
		expect(mocks.client).not.toHaveBeenCalled();
	});
	test("metadata uses only GET, never launch/resume", async () => {
		await runPrivateProfile("lease-metadata", "project", "lease", {
			org: "org",
		});
		expect(mocks.get).toHaveBeenCalledWith(
			"/projects/{projectId}/execution-leases/{leaseId}",
			expect.not.objectContaining({ body: expect.anything() }),
		);
		expect(mocks.post).not.toHaveBeenCalled();
	});
	test("revoke pins owner, connection and inclusive version fence", async () => {
		await runPrivateProfile("revoke", "project", "connection", {
			org: "org",
			owner: "owner",
			version: "3",
			confirm: "project",
		});
		expect(mocks.post).toHaveBeenCalledWith(
			"/projects/{projectId}/private-profile-connections/{connectionId}/revoke",
			expect.objectContaining({
				body: {
					organizationId: "org",
					ownerId: "owner",
					version: 3,
					confirmation: "project",
				},
			}),
		);
	});
	test("requires explicit launch/revoke target confirmation", async () => {
		await expect(
			runPrivateProfile("lease-launch", "project", "lease", { org: "org" }),
		).rejects.toThrow("confirmations");
		await expect(
			runPrivateProfile("revoke", "project", "connection", {
				org: "org",
				owner: "owner",
				version: "1",
				confirm: "other",
			}),
		).rejects.toThrow("revocation scope");
		expect(mocks.client).not.toHaveBeenCalled();
	});
	test("sanitizes nested receipts/files/protection, never blindly prints responses", () => {
		const result = privateProfileOutput({
			profileId: "p",
			content: "secret",
			files: [{ name: "auth.json", contentBase64: "secret" }],
			receipts: [
				{
					leaseId: "l",
					ciphertext: "secret",
					protection: { sourceKind: "root-owned-file", content: "secret" },
				},
			],
			protection: {
				sourceKind: "root-owned-file",
				agentUid: 10001,
				profile: "secret",
			},
		});
		expect(JSON.stringify(result)).not.toContain("secret");
		expect(result).toMatchObject({
			profileId: "p",
			files: [{ name: "auth.json", readonly: true }],
			protection: { sourceKind: "root-owned-file", agentUid: 10001 },
		});
	});
	test("sanitizes API failures, including hostile error payloads", async () => {
		mocks.post.mockResolvedValue({
			response: new Response(null, { status: 409 }),
			error: {
				code: "secret",
				message: "secret",
				files: [{ contentBase64: "secret" }],
			},
		});
		await expect(
			runPrivateProfile("revoke", "project", "connection", {
				org: "org",
				owner: "owner",
				version: "1",
				confirm: "project",
			}),
		).rejects.toThrow("PRIVATE_PROFILE_REQUEST_FAILED");
	});
	test("stdin refuses nonobject, malformed and oversized input without echoing bytes", async () => {
		async function* input(value: string) {
			yield value;
		}
		for (const value of ["[]", "null", "dummy-secret", "x".repeat(100001)]) {
			await expect(readPrivateProfileStdin(input(value))).rejects.toThrow(
				"PROFILE_INVALID",
			);
		}
		await expect(
			readPrivateProfileStdin(input('{"files":[]}')),
		).resolves.toEqual({ files: [] });
	});
}
describe("private protected profile CLI", privateProfileCliTests);
