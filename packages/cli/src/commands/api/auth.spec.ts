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
	passwordEnabled: true,
	passkeyEnabled: false,
	magicLinkEnabled: false,
	emailCodeEnabled: false,
	sessionExpiry: 604800,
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
