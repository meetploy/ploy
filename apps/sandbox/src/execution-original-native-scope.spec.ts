import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { assertOriginalNativeHandleScope } from "./execution-original-native-scope.js";

const mocks = vi.hoisted(() => ({
	create: vi.fn(),
	me: vi.fn(),
	orgs: vi.fn(),
	get: vi.fn(),
	operation: vi.fn(),
}));
vi.mock("./boat-runtime.js", () => ({ createBoatApi: mocks.create }));
const original = {
	handle: "bx_PUBLIC-original",
	organizationId: "team_PUBLIC-original",
};
function initializeOriginalNamespace() {
	vi.resetAllMocks();
	vi.stubEnv("BOAT_ORG", "PUBLIC-reassigned-alias");
	mocks.me.mockResolvedValue({
		ok: true,
		user: {
			id: "PUBLIC-account",
			accountStatus: "active",
			suspended: false,
			closed: false,
		},
	});
	mocks.orgs.mockResolvedValue({
		ok: true,
		orgs: [
			{
				id: original.organizationId,
				name: "PUBLIC-renamed",
				type: "org",
				role: "member",
				active: false,
			},
			{
				id: "team_PUBLIC-other",
				name: "PUBLIC-reassigned-alias",
				type: "org",
				role: "owner",
				active: true,
			},
		],
	});
	mocks.get.mockResolvedValue({
		ok: true,
		sandbox: { id: original.handle, team: { id: original.organizationId } },
	});
	mocks.operation.mockResolvedValue({
		operation: {
			id: "PUBLIC-operation",
			kind: "sandbox",
			targetId: original.handle,
			status: "completed",
		},
	});
	mocks.create.mockReturnValue({
		me: mocks.me,
		listOrganizations: mocks.orgs,
		get: mocks.get,
		getDeletionOperation: mocks.operation,
	});
}
function originalNamespaceTests() {
	beforeEach(initializeOriginalNamespace);
	afterEach(() => vi.unstubAllEnvs());
	it("uses the original ID after alias reassignment and owner demotion, without a fresh growth grant", async () => {
		await expect(
			assertOriginalNativeHandleScope(original),
		).resolves.toBeUndefined();
		expect(mocks.get).toHaveBeenCalledWith(
			{ sandboxId: original.handle },
			expect.objectContaining({ signal: expect.any(AbortSignal) }),
		);
	});
	it("checks personal ownership by actual account and creator IDs, never the billing wallet label", async () => {
		mocks.orgs.mockResolvedValue({
			ok: true,
			orgs: [
				{
					id: "PUBLIC-account",
					name: "personal",
					type: "personal",
					role: "owner",
					active: false,
				},
			],
		});
		mocks.get.mockResolvedValue({
			ok: true,
			sandbox: { id: original.handle, createdById: "PUBLIC-account" },
		});
		await expect(
			assertOriginalNativeHandleScope({
				...original,
				organizationId: "PUBLIC-account",
			}),
		).resolves.toBeUndefined();
	});
	it.each([
		"wrong-org",
		"alias-not-id",
		"wrong-handle",
		"resource-404",
		"operation-404",
		"wrong-operation-target",
	])(
		"keeps %s unconfirmed instead of declaring deletion or adopting another namespace",
		async (kind) => {
			const value = {
				...original,
				...(kind.includes("operation")
					? { acceptedDeletionOperationId: "PUBLIC-operation" }
					: {}),
			};
			if (kind === "wrong-org") {
				mocks.get.mockResolvedValue({
					ok: true,
					sandbox: { id: original.handle, team: { id: "team_PUBLIC-other" } },
				});
			}
			if (kind === "alias-not-id") {
				value.organizationId = "PUBLIC-renamed";
			}
			if (kind === "wrong-handle") {
				mocks.get.mockResolvedValue({
					ok: true,
					sandbox: {
						id: "bx_PUBLIC-other",
						team: { id: original.organizationId },
					},
				});
			}
			if (kind === "resource-404") {
				mocks.get.mockRejectedValue(new Response(null, { status: 404 }));
			}
			if (kind === "operation-404") {
				mocks.operation.mockRejectedValue(new Response(null, { status: 404 }));
			}
			if (kind === "wrong-operation-target") {
				mocks.operation.mockResolvedValue({
					operation: {
						id: "PUBLIC-operation",
						kind: "sandbox",
						targetId: "bx_PUBLIC-other",
					},
				});
			}
			await expect(assertOriginalNativeHandleScope(value)).rejects.toThrow(
				"EXECUTION_NATIVE_NAMESPACE_UNAVAILABLE",
			);
		},
	);
	it("can reconcile the exact durably accepted operation after the original machine is gone", async () => {
		mocks.get.mockRejectedValue(new Response(null, { status: 404 }));
		await expect(
			assertOriginalNativeHandleScope({
				...original,
				acceptedDeletionOperationId: "PUBLIC-operation",
			}),
		).resolves.toBeUndefined();
		expect(mocks.get).not.toHaveBeenCalled();
		expect(mocks.operation).toHaveBeenCalledWith(
			{ operationId: "PUBLIC-operation" },
			expect.objectContaining({ signal: expect.any(AbortSignal) }),
		);
	});
}
describe(
	"original private native namespace read/stop/erase",
	originalNamespaceTests,
);
