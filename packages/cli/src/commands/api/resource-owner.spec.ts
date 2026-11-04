import { spawnSync } from "node:child_process";
import { constants } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { beforeEach, describe, expect, it, vi } from "vitest";

import { resourceOwnerIssuerFixture } from "@meetploy/sandbox-core/testing/resource-owner";

import {
	createResourceOwnerCommand,
	readBoundedPublicFile,
} from "./resource-owner.js";

import type * as fsPromises from "node:fs/promises";

const mocks = vi.hoisted(() => ({
	get: vi.fn(),
	post: vi.fn(),
	read: vi.fn(),
	stat: vi.fn(),
	client: vi.fn(),
	open: vi.fn(),
	close: vi.fn(),
	fileRead: vi.fn(),
	unboundedRead: vi.fn(),
}));
vi.mock("node:fs/promises", () => ({
	readFile: mocks.unboundedRead,
	stat: mocks.stat,
	open: mocks.open,
}));
vi.mock("@/lib/api-client.js", () => ({
	getApiClient: mocks.client,
	ApiClientError: class extends Error {
		constructor(
			message: string,
			public status: number,
		) {
			super(message);
		}
	},
}));

function initializeResourceOwnerCli() {
	vi.resetAllMocks();
	vi.spyOn(console, "log").mockImplementation(() => {});
	mocks.client.mockResolvedValue({ GET: mocks.get, POST: mocks.post });
	mocks.get.mockResolvedValue({
		data: { executionAuthorized: false },
		response: { status: 200 },
	});
	mocks.post.mockResolvedValue({
		data: { grant: { status: "active" } },
		response: { status: 200 },
	});
	mocks.stat.mockResolvedValue({ size: 1000 });
	mocks.read.mockResolvedValue(
		JSON.stringify({
			backend: {
				issuerId: "PUBLIC-issuer",
				trustedBackendOwnerId: "PUBLIC-owner",
				backendPrincipalId: "PUBLIC-principal",
				backendDeploymentId: "PUBLIC-deployment",
				canonicalBackendOrigin: "https://source.example.invalid",
				signer: {
					issuerId: "PUBLIC-issuer",
					keyId: "PUBLIC-key",
					keyRevision: 1,
					publicKeySha256: "a".repeat(64),
				},
			},
			native: { accountId: "PUBLIC-account", organizationId: "team_PUBLIC" },
		}),
	);
	mocks.unboundedRead.mockImplementation(async () => mocks.read());
	mocks.fileRead.mockImplementation(
		async (
			buffer: Buffer,
			offset: number,
			length: number,
			position: number,
		) => {
			const data = Buffer.from(await mocks.read());
			const bytesRead = Math.max(0, Math.min(length, data.length - position));
			data.copy(buffer, offset, position, position + bytesRead);
			return { bytesRead, buffer };
		},
	);
	mocks.open.mockImplementation(async () => ({
		stat: async () => ({ isFile: () => true, ...(await mocks.stat()) }),
		read: mocks.fileRead,
		close: mocks.close,
	}));
}
const approve = [
	"approve",
	"PUBLIC-project",
	"--selection",
	"public.json",
	"--expected-policy-revision",
	"7",
	"--expected-grant-revision",
	"absent",
	"--confirm",
	"PUBLIC-project",
];
function cliTests() {
	beforeEach(initializeResourceOwnerCli);
	it("uses the authenticated typed project endpoint for metadata inspection", async () => {
		await createResourceOwnerCommand().parseAsync(
			["inspect", "PUBLIC-project", "--binding-id", "PUBLIC-binding", "--json"],
			{ from: "user" },
		);
		expect(mocks.get).toHaveBeenCalledWith(
			"/projects/{projectId}/sandbox-policy/resource-owner",
			{
				params: {
					path: { projectId: "PUBLIC-project" },
					query: { bindingId: "PUBLIC-binding" },
				},
			},
		);
	});
	it("explicit approval sends only public selection and exact revision/confirmation pins", async () => {
		await createResourceOwnerCommand().parseAsync(approve, { from: "user" });
		expect(mocks.post).toHaveBeenCalledWith(
			"/projects/{projectId}/sandbox-policy/resource-owner/approve",
			expect.objectContaining({
				params: { path: { projectId: "PUBLIC-project" } },
				body: expect.objectContaining({
					confirmation: "PUBLIC-project",
					expectedPolicyRevision: 7,
					expectedGrantRevision: null,
				}),
			}),
		);
		expect(JSON.stringify(mocks.post.mock.calls)).not.toContain("PRIVATE KEY");
	});
	it.each([
		"private-key",
		"unknown-field",
		"grown-file",
		"credentials-url",
		"bad-confirmation",
	])("rejects %s before any HTTP upload", async (kind) => {
		const args = [...approve];
		const selection = JSON.parse(await mocks.read());
		if (kind === "private-key") {
			mocks.read.mockResolvedValue("-----BEGIN PRIVATE KEY----- PUBLIC");
		}
		if (kind === "unknown-field") {
			selection.backend.privateKey = "PUBLIC-secret";
			mocks.read.mockResolvedValue(JSON.stringify(selection));
		}
		if (kind === "grown-file") {
			mocks.read.mockResolvedValue(" ".repeat(17000));
		}
		if (kind === "credentials-url") {
			selection.backend.canonicalBackendOrigin =
				"https://PUBLIC:PUBLIC@source.example.invalid";
			mocks.read.mockResolvedValue(JSON.stringify(selection));
		}
		if (kind === "bad-confirmation") {
			args[args.length - 1] = "PUBLIC-other";
		}
		await expect(
			createResourceOwnerCommand().parseAsync(args, { from: "user" }),
		).rejects.toThrow();
		expect(mocks.post).not.toHaveBeenCalled();
	});
	it("certification never accepts a caller observation or credentials body", async () => {
		await createResourceOwnerCommand().parseAsync(
			["certify", "PUBLIC-project"],
			{ from: "user" },
		);
		expect(mocks.post).toHaveBeenCalledWith(
			"/projects/{projectId}/sandbox-policy/resource-owner/certification",
			{ params: { path: { projectId: "PUBLIC-project" } }, body: {} },
		);
	});
	it("revocation requires an existing pinned revision and no native observation", async () => {
		await createResourceOwnerCommand().parseAsync(
			[
				"revoke",
				"PUBLIC-project",
				"--expected-policy-revision",
				"8",
				"--expected-grant-revision",
				"1",
				"--confirm",
				"PUBLIC-project",
			],
			{ from: "user" },
		);
		expect(mocks.post).toHaveBeenCalledWith(
			"/projects/{projectId}/sandbox-policy/resource-owner/revoke",
			expect.objectContaining({
				body: {
					confirmation: "PUBLIC-project",
					expectedPolicyRevision: 8,
					expectedGrantRevision: 1,
				},
			}),
		);
		expect(mocks.read).not.toHaveBeenCalled();
	});
	it("enrollment is a real authenticated API preview by default, not a local SQL/module invocation", async () => {
		const f = resourceOwnerIssuerFixture();
		mocks.read.mockResolvedValue(JSON.stringify({ issuer: f.issuer }));
		await createResourceOwnerCommand().parseAsync(
			[
				"enroll",
				"PUBLIC-project",
				"--descriptor",
				"public-issuer.json",
				"--expected-policy-revision",
				"7",
				"--expected-grant-revision",
				"1",
			],
			{ from: "user" },
		);
		expect(mocks.post).toHaveBeenCalledWith(
			"/projects/{projectId}/sandbox-policy/resource-owner/enroll",
			expect.objectContaining({
				params: { path: { projectId: "PUBLIC-project" } },
				body: expect.objectContaining({
					mode: "preview",
					expectedSourceHead: null,
					descriptorHash: null,
					expectedPolicyRevision: 7,
					expectedGrantRevision: 1,
					issuer: f.issuer,
				}),
			}),
		);
	});
	it.each(["confirmation", "source-head", "descriptor-hash"])(
		"operator apply requires the actual displayed %s pin before any HTTP operation",
		async (missing) => {
			const f = resourceOwnerIssuerFixture();
			mocks.read.mockResolvedValue(JSON.stringify({ issuer: f.issuer }));
			const args = [
				"enroll",
				"PUBLIC-project",
				"--descriptor",
				"public-issuer.json",
				"--expected-policy-revision",
				"7",
				"--expected-grant-revision",
				"1",
				"--apply",
			];
			if (missing !== "confirmation") {
				args.push("--confirm", "PUBLIC-project");
			}
			if (missing !== "source-head") {
				args.push("--source-head", "a".repeat(64));
			}
			if (missing !== "descriptor-hash") {
				args.push("--descriptor-hash", "b".repeat(64));
			}
			await expect(
				createResourceOwnerCommand().parseAsync(args, { from: "user" }),
			).rejects.toThrow();
			expect(mocks.post).not.toHaveBeenCalled();
		},
	);
	it("pin-registration sends an explicitly approved logical alias with preview CAS pins, not native observation claims", async () => {
		const f = resourceOwnerIssuerFixture(),
			registration = {
				provider: "boat",
				image: "PUBLIC-explicit-alias",
				platformControllerSha256: "c".repeat(64),
			};
		mocks.read.mockResolvedValue(
			JSON.stringify({ issuer: f.issuer, registration }),
		);
		await createResourceOwnerCommand().parseAsync(
			[
				"pin-registration",
				"PUBLIC-project",
				"--descriptor",
				"public-pin.json",
				"--expected-policy-revision",
				"7",
				"--expected-grant-revision",
				"1",
				"--apply",
				"--confirm",
				"PUBLIC-project",
				"--source-head",
				"a".repeat(64),
				"--descriptor-hash",
				"b".repeat(64),
			],
			{ from: "user" },
		);
		expect(mocks.post).toHaveBeenCalledWith(
			"/projects/{projectId}/sandbox-policy/resource-owner/pin-registration",
			expect.objectContaining({
				body: expect.objectContaining({
					mode: "apply",
					confirmation: "PUBLIC-project",
					expectedSourceHead: "a".repeat(64),
					descriptorHash: "b".repeat(64),
					registration,
				}),
			}),
		);
	});
	it("uses one pinned regular file handle instead of unbounded readFile", async () => {
		mocks.stat.mockResolvedValue({ size: 0 });
		await createResourceOwnerCommand().parseAsync(approve, { from: "user" });
		expect(mocks.open).toHaveBeenCalledTimes(1);
		expect(mocks.unboundedRead).not.toHaveBeenCalled();
		expect(mocks.fileRead).toHaveBeenCalled();
		expect(mocks.close).toHaveBeenCalledTimes(1);
	});
	it("rejects non-regular file handles before reading or uploading", async () => {
		mocks.stat.mockResolvedValue({ size: 0, isFile: () => false });
		await expect(
			createResourceOwnerCommand().parseAsync(approve, { from: "user" }),
		).rejects.toThrow();
		expect(mocks.fileRead).not.toHaveBeenCalled();
		expect(mocks.post).not.toHaveBeenCalled();
		expect(mocks.close).toHaveBeenCalledTimes(1);
	});
	it("opens nonblocking and caps a grown selection to limit plus one byte", async () => {
		mocks.stat.mockResolvedValue({ size: 0 });
		mocks.read.mockResolvedValue(" ".repeat(100000));
		await expect(
			createResourceOwnerCommand().parseAsync(approve, { from: "user" }),
		).rejects.toThrow();
		expect((mocks.open.mock.calls[0][1] as number) & constants.O_NONBLOCK).toBe(
			constants.O_NONBLOCK,
		);
		expect(mocks.fileRead).toHaveBeenCalledTimes(1);
		expect(mocks.fileRead.mock.calls[0][2]).toBe(16385);
		expect(mocks.close).toHaveBeenCalledTimes(1);
		expect(mocks.post).not.toHaveBeenCalled();
	});
	it("a file that shrinks after stat is read only through its opened descriptor", async () => {
		mocks.stat.mockResolvedValue({ size: 16000 });
		await createResourceOwnerCommand().parseAsync(approve, { from: "user" });
		expect(mocks.open).toHaveBeenCalledTimes(1);
		expect(mocks.close).toHaveBeenCalledTimes(1);
		expect(mocks.post).toHaveBeenCalledTimes(1);
		expect(mocks.unboundedRead).not.toHaveBeenCalled();
	});
	it("the public issuer descriptor uses its own 256KiB plus one byte cap", async () => {
		mocks.stat.mockResolvedValue({ size: 0 });
		mocks.read.mockResolvedValue(" ".repeat(300000));
		await expect(
			createResourceOwnerCommand().parseAsync(
				[
					"enroll",
					"PUBLIC-project",
					"--descriptor",
					"public.json",
					"--expected-policy-revision",
					"7",
					"--expected-grant-revision",
					"1",
				],
				{ from: "user" },
			),
		).rejects.toThrow();
		expect(mocks.fileRead).toHaveBeenCalledTimes(1);
		expect(mocks.fileRead.mock.calls[0][2]).toBe(262145);
		expect(mocks.post).not.toHaveBeenCalled();
	});
	it("closes the pinned handle on a metadata read failure", async () => {
		mocks.stat.mockRejectedValue(Error("PUBLIC-stat-error"));
		await expect(
			createResourceOwnerCommand().parseAsync(approve, { from: "user" }),
		).rejects.toThrow();
		expect(mocks.close).toHaveBeenCalledTimes(1);
		expect(mocks.fileRead).not.toHaveBeenCalled();
	});
	it.skipIf(process.platform === "win32")(
		"accepts a regular symlink target by opened handle, never by reopening the path",
		async () => {
			const fs = await vi.importActual<typeof fsPromises>("node:fs/promises");
			const dir = await fs.mkdtemp(join(tmpdir(), "suneiro-cli-bounded-"));
			try {
				const target = join(dir, "target.json"),
					alias = join(dir, "alias.json");
				await fs.writeFile(target, '{"public":true}');
				await fs.symlink(target, alias);
				mocks.open.mockImplementation(fs.open);
				expect(await readBoundedPublicFile(alias, 16384)).toBe(
					'{"public":true}',
				);
				expect(mocks.open).toHaveBeenCalledTimes(1);
				expect(mocks.unboundedRead).not.toHaveBeenCalled();
			} finally {
				await fs.rm(dir, { recursive: true, force: true });
			}
		},
	);
	it.skipIf(process.platform === "win32")(
		"rejects a real FIFO without waiting for a writer",
		async () => {
			const fs = await vi.importActual<typeof fsPromises>("node:fs/promises");
			const dir = await fs.mkdtemp(join(tmpdir(), "suneiro-cli-fifo-"));
			try {
				const fifo = join(dir, "input.fifo");
				const made = spawnSync("/usr/bin/mkfifo", [fifo], {
					encoding: "utf8",
					timeout: 3000,
				});
				expect(made.status).toBe(0);
				mocks.open.mockImplementation(fs.open);
				await expect(readBoundedPublicFile(fifo, 16384)).rejects.toThrow(
					"regular file",
				);
			} finally {
				await fs.rm(dir, { recursive: true, force: true });
			}
		},
	);
}
describe("genuine resource-owner API CLI", cliTests);
