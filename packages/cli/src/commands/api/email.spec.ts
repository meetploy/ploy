import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createEmailCommand } from "./email.js";

const mockClient = {
	GET: vi.fn(),
	POST: vi.fn(),
	PATCH: vi.fn(),
	DELETE: vi.fn(),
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

function ok(data: unknown, status = 200) {
	return { data, error: undefined, response: { status } };
}

const domain = {
	id: "dom1",
	domain: "mail.example.com",
	kind: "custom",
	status: "pending",
	createdAt: "2026-01-01T00:00:00.000Z",
	verifiedAt: null,
	lastCheckedAt: null,
	lastError: null,
	managedDns: false,
	receivingEnabled: false,
	recordsCheckedAt: null,
	records: [
		{
			purpose: "dmarc",
			type: "TXT",
			name: "_dmarc.mail.example.com",
			value: "v=DMARC1; p=none;",
			priority: null,
			optional: true,
			check: { status: "missing", found: [], hint: null },
		},
	],
};

const overview = {
	access: {
		status: "approved",
		useCase: "Receipts",
		reviewNote: null,
		projectDailyLimit: 100,
		createdAt: "2026-01-01T00:00:00.000Z",
		reviewedAt: null,
	},
	domains: [domain],
};

function runEmail(args: string[]): Promise<unknown> {
	return createEmailCommand().parseAsync(args, { from: "user" });
}

describe("email command", () => {
	let output: string[];
	let errors: string[];
	const originalLog = console.log;
	const originalError = console.error;
	const originalExit = process.exit.bind(process);

	beforeEach(() => {
		output = [];
		errors = [];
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

	afterEach(() => {
		console.log = originalLog;
		console.error = originalError;
		process.exit = originalExit;
	});

	it("shows access and the records of each domain", async () => {
		mockClient.GET.mockResolvedValueOnce(ok(overview));

		await runEmail(["show", "--org", "org1"]);

		const text = output.join("\n");
		expect(text).toContain("Email access: approved");
		expect(text).toContain("mail.example.com  (dom1)");
		expect(text).toContain(
			"TXT   _dmarc.mail.example.com  v=DMARC1; p=none;  [missing] (optional)",
		);
		expect(mockClient.GET).toHaveBeenCalledWith("/orgs/{orgId}/email", {
			params: { path: { orgId: "org1" } },
		});
	});

	it("outputs JSON with --json", async () => {
		mockClient.GET.mockResolvedValueOnce(ok(overview));

		await runEmail(["show", "--org", "org1", "--json"]);

		expect(JSON.parse(output.join("\n"))).toEqual(overview);
	});

	it("requests access with a use case", async () => {
		mockClient.POST.mockResolvedValueOnce(ok({ access: overview.access }));

		await runEmail([
			"request-access",
			"--org",
			"org1",
			"--use-case",
			"Receipts",
		]);

		expect(mockClient.POST).toHaveBeenCalledWith("/orgs/{orgId}/email/access", {
			params: { path: { orgId: "org1" } },
			body: { useCase: "Receipts" },
		});
	});

	it("adds a domain", async () => {
		mockClient.POST.mockResolvedValueOnce(ok({ domain }, 201));

		await runEmail(["domain", "add", "mail.example.com", "--org", "org1"]);

		expect(mockClient.POST).toHaveBeenCalledWith(
			"/orgs/{orgId}/email/domains",
			{
				params: { path: { orgId: "org1" } },
				body: { domain: "mail.example.com" },
			},
		);
		expect(output.join("\n")).toContain("Records to add at your DNS provider");
	});

	it("adds a receive-only domain through its own endpoint", async () => {
		mockClient.POST.mockResolvedValueOnce(
			ok({ domain: { ...domain, receiveOnly: true } }, 201),
		);

		await runEmail([
			"domain",
			"add",
			"in.example.com",
			"--receive-only",
			"--org",
			"org1",
		]);

		expect(mockClient.POST).toHaveBeenCalledWith(
			"/orgs/{orgId}/email/receive-only-domains",
			{
				params: { path: { orgId: "org1" } },
				body: { domain: "in.example.com" },
			},
		);
		expect(output.join("\n")).toContain("custom, pending, receive-only");
	});

	it("verifies a domain referenced by name", async () => {
		mockClient.GET.mockResolvedValueOnce(ok(overview));
		mockClient.POST.mockResolvedValueOnce(ok({ domain }));

		await runEmail(["domain", "verify", "Mail.Example.com", "--org", "org1"]);

		expect(mockClient.POST).toHaveBeenCalledWith(
			"/orgs/{orgId}/email/domains/{domainId}/verify",
			{ params: { path: { orgId: "org1", domainId: "dom1" } } },
		);
	});

	it("turns receiving on", async () => {
		mockClient.GET.mockResolvedValueOnce(ok(overview));
		mockClient.PATCH.mockResolvedValueOnce(
			ok({ domain: { ...domain, receivingEnabled: true } }),
		);

		await runEmail(["domain", "receiving", "dom1", "on", "--org", "org1"]);

		expect(mockClient.PATCH).toHaveBeenCalledWith(
			"/orgs/{orgId}/email/domains/{domainId}",
			{
				params: { path: { orgId: "org1", domainId: "dom1" } },
				body: { receivingEnabled: true },
			},
		);
	});

	it("shows other senders and sets the DMARC policy", async () => {
		const googleDmarc = {
			setting: "auto",
			policy: "none",
			owner: "ploy",
			record: "v=DMARC1; p=none;",
			recordPolicy: "none",
			otherSenders: [
				{
					kind: "mx",
					name: "mail.example.com",
					value: "aspmx.l.google.com",
					detail: "aspmx.l.google.com",
					service: "Google Workspace",
				},
			],
		};
		const onPloyDns = {
			domains: [{ ...domain, managedDns: true, dmarc: googleDmarc }],
		};
		mockClient.GET.mockResolvedValue(ok({ ...overview, ...onPloyDns }));
		mockClient.PATCH.mockResolvedValueOnce(
			ok({
				domain: {
					...domain,
					managedDns: true,
					dmarc: {
						...googleDmarc,
						setting: "reject",
						policy: "reject",
						record: "v=DMARC1; p=reject; sp=reject; adkim=r; aspf=r",
					},
				},
			}),
		);

		await runEmail(["domain", "dmarc", "mail.example.com", "--org", "org1"]);
		const shown = output.join("\n");
		expect(shown).toContain("DMARC: p=none (automatic), written to Ploy DNS");
		expect(shown).toContain(
			"- Google Workspace: aspmx.l.google.com (MX at mail.example.com)",
		);
		expect(shown).toContain("Ploy set DMARC to p=none");

		output = [];
		await runEmail([
			"domain",
			"dmarc",
			"mail.example.com",
			"reject",
			"--org",
			"org1",
		]);
		expect(mockClient.PATCH).toHaveBeenCalledWith(
			"/orgs/{orgId}/email/domains/{domainId}",
			{
				params: { path: { orgId: "org1", domainId: "dom1" } },
				body: { dmarcPolicy: "reject" },
			},
		);
		expect(output.join("\n")).toContain("DMARC is set to p=reject anyway");
	});

	it("hands a DMARC record back to Ploy", async () => {
		mockClient.GET.mockResolvedValueOnce(ok(overview));
		mockClient.POST.mockResolvedValueOnce(ok({ domain }));

		await runEmail(["domain", "dmarc", "dom1", "--restore", "--org", "org1"]);

		expect(mockClient.POST).toHaveBeenCalledWith(
			"/orgs/{orgId}/email/domains/{domainId}/dmarc/restore",
			{ params: { path: { orgId: "org1", domainId: "dom1" } } },
		);
	});

	it("rejects an unknown DMARC policy", async () => {
		await expect(
			runEmail(["domain", "dmarc", "dom1", "strict", "--org", "org1"]),
		).rejects.toThrow("process.exit(1)");
		expect(mockClient.PATCH).not.toHaveBeenCalled();
	});

	it("rejects an unknown receiving state", async () => {
		await expect(
			runEmail(["domain", "receiving", "dom1", "maybe", "--org", "org1"]),
		).rejects.toThrow("process.exit(1)");
		expect(mockClient.PATCH).not.toHaveBeenCalled();
	});

	it("only removes a domain with --yes", async () => {
		mockClient.GET.mockResolvedValue(ok(overview));
		mockClient.DELETE.mockResolvedValueOnce(ok({ success: true }));

		await expect(
			runEmail(["domain", "remove", "mail.example.com", "--org", "org1"]),
		).rejects.toThrow("process.exit(1)");
		expect(mockClient.DELETE).not.toHaveBeenCalled();

		await runEmail([
			"domain",
			"remove",
			"mail.example.com",
			"--org",
			"org1",
			"--yes",
		]);
		expect(mockClient.DELETE).toHaveBeenCalledWith(
			"/orgs/{orgId}/email/domains/{domainId}",
			{ params: { path: { orgId: "org1", domainId: "dom1" } } },
		);
	});

	const failedInbound = {
		id: "inb1",
		createdAt: "2026-11-24T16:48:00.000Z",
		projectId: "prj1",
		projectName: "support",
		recipient: "support@example.com",
		from: "Jane <jane@example.org>",
		subject: "Partnership",
		status: "failed",
		attempts: 4,
		nextAttemptAt: null,
		rejectReason: null,
		error: "EmailError: The daily email limit has been reached.",
		deliveredAt: null,
		retryable: true,
		manualRetriesRemaining: 3,
	};

	it("lists received email with its retry state", async () => {
		mockClient.GET.mockResolvedValueOnce(ok({ messages: [failedInbound] }));

		await runEmail(["inbound", "list", "--org", "org1", "--project", "prj1"]);

		expect(mockClient.GET).toHaveBeenCalledWith("/orgs/{orgId}/email/inbound", {
			params: { path: { orgId: "org1" }, query: { projectId: "prj1" } },
		});
		const text = output.join("\n");
		expect(text).toContain("inb1  failed");
		expect(text).toContain(
			"Error: EmailError: The daily email limit has been reached.",
		);
		expect(text).toContain("Retryable: yes (3 left)");
	});

	it("retries a failed received email", async () => {
		mockClient.POST.mockResolvedValueOnce(
			ok({
				message: {
					...failedInbound,
					status: "received",
					attempts: 0,
					error: null,
					retryable: false,
					manualRetriesRemaining: 2,
				},
			}),
		);

		await runEmail(["inbound", "retry", "inb1", "--org", "org1"]);

		expect(mockClient.POST).toHaveBeenCalledWith(
			"/orgs/{orgId}/email/inbound/{id}/retry",
			{ params: { path: { orgId: "org1", id: "inb1" } } },
		);
		expect(output.join("\n")).toContain(
			"Queued inb1 for delivery again (2 manual retries left).",
		);
	});

	it("lists blocked addresses of a project and when each can be lifted", async () => {
		const address = {
			reason: "bounce",
			detail: "550 5.1.1 user unknown",
			createdAt: "2026-01-01T00:00:00.000Z",
		};
		const blocked = {
			total: 5,
			addresses: [
				{
					...address,
					email: "first@example.net",
					lift: { status: "available", availableAt: null },
				},
				{
					...address,
					email: "again@example.net",
					lift: { status: "waiting", availableAt: "2026-01-08T00:00:00.000Z" },
				},
				{
					...address,
					email: "spam@example.net",
					reason: "complaint",
					lift: { status: "support", availableAt: null },
				},
			],
		};
		mockClient.GET.mockResolvedValueOnce(ok({ reputation: {}, blocked }));

		await runEmail(["blocked", "list", "--org", "org1", "--project", "prj1"]);

		expect(mockClient.GET).toHaveBeenCalledWith(
			"/orgs/{orgId}/email/deliverability",
			{
				params: {
					path: { orgId: "org1" },
					query: { projectId: "prj1", blockedLimit: 100, blockedOffset: 0 },
				},
			},
		);
		const text = output.join("\n");
		expect(text).toContain("first@example.net  bounced");
		expect(text).toContain("550 5.1.1 user unknown");
		expect(text).toContain("Can be lifted: now");
		expect(text).toContain("Can be lifted: from 2026-01-08T00:00:00.000Z");
		expect(text).toContain("Can be lifted: only by Ploy support");
		expect(text).toContain("2 more. Continue with --offset 3.");
	});

	it("lifts a block and shows why one is refused", async () => {
		mockClient.POST.mockResolvedValueOnce(
			ok({ lift: { email: "first@example.net" } }),
		);
		const args = ["blocked", "lift", "First@example.net", "--org", "org1"];
		await runEmail(args);
		expect(mockClient.POST).toHaveBeenCalledWith(
			"/orgs/{orgId}/email/blocked/lift",
			{
				params: { path: { orgId: "org1" } },
				body: { email: "First@example.net" },
			},
		);
		expect(output.join("\n")).toContain(
			"Lifted the block of first@example.net",
		);

		mockClient.POST.mockResolvedValueOnce({
			data: undefined,
			error: { message: "The block can be lifted from 2026-01-08 00:00 UTC." },
			response: { status: 409 },
		});
		await expect(runEmail(args)).rejects.toThrow("process.exit(1)");
		expect(errors.join("\n")).toContain("from 2026-01-08 00:00 UTC");
	});

	it("reports API errors with a hint", async () => {
		mockClient.GET.mockResolvedValueOnce({
			data: undefined,
			error: { message: "Forbidden" },
			response: { status: 403 },
		});

		await expect(runEmail(["show", "--org", "org1"])).rejects.toThrow(
			"process.exit(1)",
		);
		expect(errors.join("\n")).toContain("Error: Forbidden");
		expect(errors.join("\n")).toContain("owners and admins");
	});
});
