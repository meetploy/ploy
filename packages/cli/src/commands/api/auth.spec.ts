import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createAuthCommand } from "./auth.js";

const mockClient = {
	GET: vi.fn(),
	POST: vi.fn(),
	PATCH: vi.fn(),
};

vi.mock("@/lib/api-client.js", () => ({
	getApiClient: vi.fn(() => Promise.resolve(mockClient)),
	ApiClientError: class ApiClientError extends Error {
		public status: number;
		public code?: string;
		public constructor(message: string, status: number, code?: string) {
			super(message);
			this.status = status;
			this.code = code;
		}
	},
}));

function ok(data: unknown) {
	return { data, error: undefined, response: { status: 200 } };
}

const binding = {
	id: "ab1",
	projectId: "proj1",
	projectName: "my-app",
	projectUrl: "https://my-app.example.com",
	databaseId: "db1",
	databaseName: "auth",
	bindingName: "PLOY_AUTH",
	allowSignups: true,
	requireName: false,
	displayName: null as string | null,
	allowPlusAddresses: false,
	blockDisposableEmails: true,
	blockAbusiveIps: true,
	blockedEmailDomains: ["competitor.example"],
	allowedSignupEmails: ["@corp.example"],
	signInRecordsEnabled: true,
	passwordEnabled: true,
	passkeyEnabled: false,
	magicLinkEnabled: false,
	emailCodeEnabled: false,
	sessionExpiry: 604800,
	accessTokenTtl: 3600,
	requireEmailVerification: false,
	emailDomainId: null,
	emailFromLocalPart: "noreply",
	emailFromName: null,
	emailTemplates: null,
	providers: [
		{
			provider: "google",
			enabled: true,
			clientId: "cid",
			hasClientSecret: true,
			teamId: null,
			keyId: null,
			audiences: [],
			authorizedParties: ["ios-client"],
			requireNonce: false,
		},
	],
	createdAt: null,
	updatedAt: null,
};

const emailOverview = {
	access: null,
	domains: [{ id: "dom1", domain: "mail.example.com", records: [] }],
};

function runAuth(args: string[]): Promise<unknown> {
	return createAuthCommand().parseAsync(args, { from: "user" });
}

describe("auth command", () => {
	let output: string[];
	let errors: string[];
	let scratchDir: string;
	const originalLog = console.log;
	const originalError = console.error;
	const originalExit = process.exit.bind(process);

	beforeEach(async () => {
		output = [];
		errors = [];
		scratchDir = await mkdtemp(join(tmpdir(), "ploy-cli-auth-"));
		console.log = (...args: unknown[]) => {
			output.push(args.map(String).join(" "));
		};
		console.error = (...args: unknown[]) => {
			errors.push(args.map(String).join(" "));
		};
		process.exit = vi.fn((code?: number) => {
			throw new Error(`process.exit(${String(code)})`);
		}) as never;
		vi.clearAllMocks();
	});

	afterEach(async () => {
		console.log = originalLog;
		console.error = originalError;
		process.exit = originalExit;
		await rm(scratchDir, { recursive: true, force: true });
	});

	it("lists auth bindings with their settings", async () => {
		mockClient.GET.mockResolvedValueOnce(ok({ authBindings: [binding] }));

		await runAuth(["list", "--org", "org1"]);

		const text = output.join("\n");
		expect(text).toContain("my-app  (ab1)");
		expect(text).toContain("Sign-ups:             open");
		expect(text).toContain("Sign-in methods:      password,google");
	});

	it("lists as JSON, filtered by project", async () => {
		mockClient.GET.mockResolvedValueOnce(ok({ authBindings: [binding] }));

		await runAuth(["list", "--org", "org1", "--project", "proj1", "--json"]);

		expect(JSON.parse(output.join("\n"))).toEqual([binding]);
		expect(mockClient.GET).toHaveBeenCalledWith("/orgs/{id}/auth-bindings", {
			params: { path: { id: "org1" }, query: { projectId: "proj1" } },
		});
	});

	it("updates only the settings that were passed", async () => {
		mockClient.GET.mockResolvedValueOnce(ok({ authBindings: [binding] }));
		mockClient.GET.mockResolvedValueOnce(ok(emailOverview));
		mockClient.PATCH.mockResolvedValueOnce(
			ok({ message: "Updated", authBinding: binding }),
		);
		const templates = join(scratchDir, "templates.json");
		await writeFile(
			templates,
			JSON.stringify({ verify_email: { subject: "Confirm your email" } }),
		);

		await runAuth([
			"update",
			"my-app",
			"--org",
			"org1",
			"--no-allow-signups",
			"--magic-link",
			"--no-password",
			"--require-email-verification",
			"--verification-link-same-browser",
			"--session-expiry",
			"86400",
			"--email-domain",
			"mail.example.com",
			"--email-from-local-part",
			"hello",
			"--email-from-name",
			"",
			"--templates",
			templates,
		]);

		expect(mockClient.PATCH).toHaveBeenCalledWith(
			"/orgs/{id}/auth-bindings/{authBindingId}",
			{
				params: { path: { id: "org1", authBindingId: "ab1" } },
				body: {
					allowSignups: false,
					passwordEnabled: false,
					magicLinkEnabled: true,
					requireEmailVerification: true,
					verificationLinkSameBrowser: true,
					sessionExpiry: 86400,
					emailDomainId: "dom1",
					emailFromLocalPart: "hello",
					emailFromName: null,
					emailTemplates: { verify_email: { subject: "Confirm your email" } },
				},
			},
		);
		expect(output.join("\n")).toContain("Auth settings updated.");
	});

	it("sets and clears the display name", async () => {
		mockClient.GET.mockResolvedValue(ok({ authBindings: [binding] }));
		mockClient.PATCH.mockResolvedValueOnce(
			ok({
				message: "Updated",
				authBinding: { ...binding, displayName: "Acme & Co" },
			}),
		);
		const update = (...args: string[]) =>
			runAuth(["update", "ab1", "--org", "org1", ...args]);

		await update("--display-name", "Acme & Co");
		expect(mockClient.PATCH.mock.calls[0][1]).toMatchObject({
			body: { displayName: "Acme & Co" },
		});
		expect(output.join("\n")).toContain("Display name:         Acme & Co");

		output.length = 0;
		mockClient.PATCH.mockResolvedValue(
			ok({ message: "Updated", authBinding: binding }),
		);
		await update("--no-display-name");
		await update("--display-name", "");
		await update("--require-name");
		expect(
			mockClient.PATCH.mock.calls
				.slice(1)
				.map(([, options]) => (options as { body: unknown }).body),
		).toEqual([
			{ displayName: null },
			{ displayName: null },
			{ requireName: true },
		]);
		expect(output.join("\n")).toContain(
			"Display name:         none (shows my-app)",
		);
	});

	it("clears the sender domain with 'none'", async () => {
		mockClient.GET.mockResolvedValueOnce(ok({ authBindings: [binding] }));
		mockClient.PATCH.mockResolvedValueOnce(
			ok({ message: "Updated", authBinding: binding }),
		);

		await runAuth([
			"update",
			"proj1",
			"--org",
			"org1",
			"--email-domain",
			"none",
		]);

		expect(mockClient.PATCH.mock.calls[0][1]).toMatchObject({
			body: { emailDomainId: null },
		});
	});

	it("updates the native sign-in settings of one provider", async () => {
		mockClient.GET.mockResolvedValueOnce(ok({ authBindings: [binding] }));
		mockClient.PATCH.mockResolvedValueOnce(
			ok({ message: "Updated", authBinding: binding }),
		);

		await runAuth([
			"update",
			"ab1",
			"--org",
			"org1",
			"--access-token-ttl",
			"900",
			"--provider",
			"apple",
			"--audience",
			"com.example.app",
			"--audience",
			"com.example.watch",
			"--require-nonce",
		]);

		expect(mockClient.PATCH.mock.calls[0][1]).toMatchObject({
			body: {
				accessTokenTtl: 900,
				providers: {
					apple: {
						audiences: ["com.example.app", "com.example.watch"],
						requireNonce: true,
					},
				},
			},
		});
		expect(output.join("\n")).toContain("azp ios-client");
	});

	it("updates the sign-up screening settings", async () => {
		mockClient.GET.mockResolvedValueOnce(ok({ authBindings: [binding] }));
		mockClient.PATCH.mockResolvedValueOnce(
			ok({ message: "Updated", authBinding: binding }),
		);

		await runAuth([
			"update",
			"ab1",
			"--org",
			"org1",
			"--no-block-abusive-ips",
			"--blocked-email-domains",
			"A.example, b.example,a.example",
		]);

		expect(mockClient.PATCH.mock.calls[0][1]).toMatchObject({
			body: {
				blockAbusiveIps: false,
				blockedEmailDomains: ["a.example", "b.example"],
			},
		});
		const text = output.join("\n");
		expect(text).toContain("Abusive IPs:          refused at sign-up");
		expect(text).toContain("Blocked domains:      competitor.example");
	});

	it("turns sign-in records on, and off only with --yes", async () => {
		const update = async (...flags: string[]) => {
			mockClient.GET.mockResolvedValueOnce(ok({ authBindings: [binding] }));
			mockClient.PATCH.mockResolvedValueOnce(
				ok({ message: "Updated", authBinding: binding }),
			);
			await runAuth(["update", "ab1", "--org", "org1", ...flags]);
			return (mockClient.PATCH.mock.lastCall?.[1] as { body: unknown }).body;
		};
		expect(await update("--sign-in-records")).toEqual({
			signInRecordsEnabled: true,
		});
		expect(output.join("\n")).toContain(
			"Sign-in records:      kept for 90 days",
		);
		expect(await update("--no-sign-in-records", "--yes")).toEqual({
			signInRecordsEnabled: false,
			signInRecordsConfirmation: "DELETE",
		});
		mockClient.PATCH.mockClear();
		await expect(
			runAuth(["update", "ab1", "--org", "org1", "--no-sign-in-records"]),
		).rejects.toThrow("process.exit(1)");
		expect(errors.join("\n")).toContain("Re-run with --yes to confirm");
		expect(mockClient.PATCH).not.toHaveBeenCalled();
	});

	it("clears the blocked domains with 'none' and refuses invalid ones", async () => {
		mockClient.GET.mockResolvedValueOnce(ok({ authBindings: [binding] }));
		mockClient.PATCH.mockResolvedValueOnce(
			ok({ message: "Updated", authBinding: binding }),
		);
		await runAuth([
			"update",
			"ab1",
			"--org",
			"org1",
			"--blocked-email-domains",
			"none",
		]);
		expect(mockClient.PATCH.mock.calls[0][1]).toMatchObject({
			body: { blockedEmailDomains: [] },
		});

		const command = createAuthCommand();
		command.exitOverride();
		for (const sub of command.commands) {
			sub.exitOverride();
			sub.configureOutput({ writeErr: () => undefined });
		}
		await expect(
			command.parseAsync(
				[
					"update",
					"ab1",
					"--org",
					"org1",
					"--blocked-email-domains",
					"not a domain",
				],
				{ from: "user" },
			),
		).rejects.toThrow("is not a valid domain");
	});

	it("updates and clears the allowed sign-up emails", async () => {
		mockClient.GET.mockResolvedValue(ok({ authBindings: [binding] }));
		mockClient.PATCH.mockResolvedValue(
			ok({ message: "Updated", authBinding: binding }),
		);
		await runAuth([
			"update",
			"ab1",
			"--org",
			"org1",
			"--allowed-signup-emails",
			"Jane@X.com,@corp.example",
		]);
		expect(mockClient.PATCH.mock.calls[0][1]).toMatchObject({
			body: { allowedSignupEmails: ["jane@x.com", "@corp.example"] },
		});
		expect(output.join("\n")).toContain("Allowed sign-ups:     @corp.example");
		await runAuth([
			"update",
			"ab1",
			"--org",
			"org1",
			"--allowed-signup-emails",
			"none",
		]);
		expect(mockClient.PATCH.mock.calls[1][1]).toMatchObject({
			body: { allowedSignupEmails: [] },
		});
	});

	it("refuses an update without settings", async () => {
		mockClient.GET.mockResolvedValueOnce(ok({ authBindings: [binding] }));

		await expect(runAuth(["update", "ab1", "--org", "org1"])).rejects.toThrow(
			"process.exit(1)",
		);
		expect(errors.join("\n")).toContain("Nothing to change");
		expect(mockClient.PATCH).not.toHaveBeenCalled();
	});

	it("explains a project without an auth binding", async () => {
		mockClient.GET.mockResolvedValueOnce(ok({ authBindings: [] }));

		await expect(
			runAuth(["update", "other", "--org", "org1", "--no-allow-signups"]),
		).rejects.toThrow("process.exit(1)");
		expect(errors.join("\n")).toContain("first deployment");
	});

	it("requires an import file", async () => {
		const command = createAuthCommand();
		command.commands
			.find((subcommand) => subcommand.name() === "import")!
			.exitOverride()
			.configureOutput({ writeErr: (text) => errors.push(text) });
		await expect(
			command.parseAsync(["import", "ab1", "--org", "org1"], { from: "user" }),
		).rejects.toThrow("required option '--file <json>' not specified");
		expect(mockClient.GET).not.toHaveBeenCalled();
		expect(mockClient.POST).not.toHaveBeenCalled();
	});

	it("imports users with their IDs, password format, and identities", async () => {
		const body = {
			users: [
				{
					id: "original-user-id",
					email: "person@example.com",
					emailVerified: true,
					passwordHash: "sensitive-hash",
					passwordHashFormat: "better-auth",
					identities: [
						{
							provider: "google",
							providerUserId: "google-user-id",
							email: "person@example.com",
							emailVerified: true,
						},
					],
				},
			],
		};
		const file = join(scratchDir, "users.json");
		await writeFile(file, JSON.stringify(body));
		mockClient.GET.mockResolvedValueOnce(ok({ authBindings: [binding] }));
		mockClient.POST.mockResolvedValueOnce(
			ok({ imported: 1, unexpected: "response-secret" }),
		);

		await runAuth(["import", "my-app", "--org", "org1", "--file", file]);

		expect(mockClient.POST).toHaveBeenCalledWith(
			"/orgs/{id}/auth-bindings/{authBindingId}/users/import",
			{
				params: { path: { id: "org1", authBindingId: "ab1" } },
				body,
			},
		);
		expect(output).toEqual(["Imported 1 users."]);
		expect(errors).toEqual([]);
	});

	it("rejects malformed JSON without exposing its contents", async () => {
		const file = join(scratchDir, "users.json");
		await writeFile(file, '{"users": [sensitive-hash');
		await expect(
			runAuth(["import", "ab1", "--org", "org1", "--file", file]),
		).rejects.toThrow("process.exit(1)");
		expect(errors).toEqual([
			"Error: Could not read import file or parse valid JSON.",
		]);
		expect(mockClient.POST).not.toHaveBeenCalled();
	});

	it("rejects unreadable import files", async () => {
		await expect(
			runAuth([
				"import",
				"ab1",
				"--org",
				"org1",
				"--file",
				join(scratchDir, "missing.json"),
			]),
		).rejects.toThrow("process.exit(1)");
		expect(errors).toEqual([
			"Error: Could not read import file or parse valid JSON.",
		]);
		expect(mockClient.POST).not.toHaveBeenCalled();
	});

	it.each([
		null,
		[],
		{ users: [{ id: "u1", email: "person@example.com" }] },
		{
			users: [
				{
					id: "u1",
					email: "person@example.com",
					emailVerified: true,
					passwordHash: 12,
				},
			],
		},
		{
			users: [
				{
					id: "u1",
					email: "person@example.com",
					emailVerified: true,
					passwordHashFormat: "unknown",
				},
			],
		},
		{
			users: [
				{
					id: "u1",
					email: "person@example.com",
					emailVerified: true,
					identities: [{ provider: "google" }],
				},
			],
		},
		{
			users: [
				{
					id: "u1",
					email: "person@example.com",
					emailVerified: true,
					token: "sensitive-token",
				},
			],
		},
	])(
		"rejects an invalid import shape %# without exposing values",
		async (body) => {
			const file = join(scratchDir, "users.json");
			await writeFile(file, JSON.stringify(body));
			await expect(
				runAuth(["import", "ab1", "--org", "org1", "--file", file]),
			).rejects.toThrow("process.exit(1)");
			expect(errors).toEqual([
				"Error: Invalid import file shape. Expected {users: [{id, email, emailVerified, ...}]}.",
			]);
			expect(mockClient.POST).not.toHaveBeenCalled();
		},
	);

	it.each([0, 101])(
		"rejects %i users without importing a partial batch",
		async (count) => {
			const file = join(scratchDir, "users.json");
			await writeFile(
				file,
				JSON.stringify({
					users: Array.from({ length: count }, (_, i) => ({
						id: `u${i}`,
						email: `user${i}@example.com`,
						emailVerified: false,
					})),
				}),
			);
			await expect(
				runAuth(["import", "ab1", "--org", "org1", "--file", file]),
			).rejects.toThrow("process.exit(1)");
			expect(errors.join("\n")).toContain("1–100 users");
			expect(mockClient.GET).not.toHaveBeenCalled();
			expect(mockClient.POST).not.toHaveBeenCalled();
		},
	);

	it("explains an unavailable import binding", async () => {
		const file = join(scratchDir, "users.json");
		await writeFile(
			file,
			JSON.stringify({
				users: [
					{ id: "u1", email: "person@example.com", emailVerified: false },
				],
			}),
		);
		mockClient.GET.mockResolvedValueOnce(ok({ authBindings: [] }));
		await expect(
			runAuth(["import", "missing", "--org", "org1", "--file", file]),
		).rejects.toThrow("process.exit(1)");
		expect(errors.join("\n")).toContain("first deployment");
		expect(mockClient.POST).not.toHaveBeenCalled();
	});

	it("does not print sensitive import API errors", async () => {
		const file = join(scratchDir, "users.json");
		await writeFile(
			file,
			JSON.stringify({
				users: [
					{ id: "u1", email: "person@example.com", emailVerified: false },
				],
			}),
		);
		mockClient.GET.mockResolvedValueOnce(ok({ authBindings: [binding] }));
		mockClient.POST.mockResolvedValueOnce({
			error: { message: "sensitive-hash" },
			response: { status: 409 },
		});
		await expect(
			runAuth(["import", "ab1", "--org", "org1", "--file", file]),
		).rejects.toThrow("process.exit(1)");
		expect(errors).toEqual([
			"Error: Failed to import users. Check binding access, file contents, and existing user or identity conflicts.",
		]);
		expect(output).toEqual([]);
	});

	it("renders an email preview", async () => {
		mockClient.GET.mockResolvedValueOnce(ok({ authBindings: [binding] }));
		mockClient.POST.mockResolvedValueOnce(
			ok({ subject: "Verify", html: "<p>Hi</p>", text: "Hi" }),
		);

		await runAuth([
			"email-preview",
			"my-app",
			"--org",
			"org1",
			"--kind",
			"verify_email",
		]);

		expect(mockClient.POST).toHaveBeenCalledWith(
			"/orgs/{id}/auth-bindings/{authBindingId}/email-preview",
			{
				params: { path: { id: "org1", authBindingId: "ab1" } },
				body: { kind: "verify_email", template: undefined },
			},
		);
		expect(output).toEqual(["Subject: Verify", "", "Hi"]);
	});
});
