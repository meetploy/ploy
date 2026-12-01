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

const overview = {
	access: null,
	domains: [
		{
			id: "dom1",
			domain: "mail.example.com",
			kind: "custom",
			status: "verified",
			records: [],
		},
	],
};

const reports = {
	enabled: true,
	address: "dmarc-0123456789abcdef0123@in.ploy.email",
	ruaTag: "rua=mailto:dmarc-0123456789abcdef0123@in.ploy.email",
	authorizationName: "mail.example.com._report._dmarc.in.ploy.email",
	published: { record: "v=DMARC1; p=none;", ruaPresent: false },
	summary: {
		windowDays: 30,
		firstReportAt: "2026-11-20T00:00:00.000Z",
		lastReportAt: "2026-11-30T00:00:00.000Z",
		reports: 10,
		reporters: ["google.com"],
		messages: 200,
		passing: 150,
		passRate: 0.75,
		dispositions: { none: 200, quarantine: 0, reject: 0 },
		publishedPolicy: "none",
		sources: [
			{
				key: "provider:Google Workspace",
				name: "Google Workspace",
				provider: "Google Workspace",
				ips: ["209.85.220.41"],
				ipCount: 1,
				messages: 50,
				passing: 0,
				passRate: 0,
				dkimAligned: 0,
				spfAligned: 0,
				significant: true,
				status: "fail",
				reasons: [{ reason: "no_dkim", messages: 50, domain: null }],
				hints: ["Mail from Google Workspace is not DKIM-signed."],
			},
		],
		readiness: {
			verdict: "not_ready",
			daysCovered: 10,
			messages: 200,
			minDays: 7,
			minMessages: 50,
			issues: ["Google Workspace: 100% of 50 messages fail DMARC."],
		},
	},
	recentReports: [],
	lastFailure: null,
};

function runEmail(args: string[]): Promise<unknown> {
	return createEmailCommand().parseAsync(args, { from: "user" });
}

describe("email domain dmarc-reports", () => {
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

	it("shows the summary, the rua tag to add and failing sources", async () => {
		mockClient.GET.mockResolvedValueOnce(ok(overview)).mockResolvedValueOnce(
			ok({ reports }),
		);

		await runEmail([
			"domain",
			"dmarc-reports",
			"mail.example.com",
			"--org",
			"org1",
			"--days",
			"14",
		]);

		expect(mockClient.GET).toHaveBeenLastCalledWith(
			"/orgs/{orgId}/email/domains/{domainId}/dmarc/reports",
			{
				params: {
					path: { orgId: "org1", domainId: "dom1" },
					query: { days: 14 },
				},
			},
		);
		const text = output.join("\n");
		expect(text).toContain(
			"Add this tag to _dmarc.mail.example.com: rua=mailto:dmarc-0123456789abcdef0123@in.ploy.email",
		);
		expect(text).toContain("200 messages, 75% pass DMARC");
		expect(text).toContain("Verdict: not ready for p=reject (10/7 days");
		expect(text).toContain("FAIL  Google Workspace  50 messages, 0% pass");
		expect(text).toContain("Mail from Google Workspace is not DKIM-signed.");
	});

	it("rejects an invalid --days", async () => {
		await expect(
			runEmail([
				"domain",
				"dmarc-reports",
				"mail.example.com",
				"--org",
				"o",
				"--days",
				"0",
			]),
		).rejects.toThrow("process.exit(1)");
		expect(errors.join("\n")).toContain("--days must be a whole number");
	});

	it("turns collection off", async () => {
		mockClient.GET.mockResolvedValueOnce(ok(overview));
		mockClient.PATCH.mockResolvedValueOnce(
			ok({ reports: { ...reports, enabled: false } }),
		);

		await runEmail([
			"domain",
			"dmarc-reports",
			"mail.example.com",
			"off",
			"--org",
			"org1",
		]);

		expect(mockClient.PATCH).toHaveBeenCalledWith(
			"/orgs/{orgId}/email/domains/{domainId}/dmarc/reports",
			{
				params: { path: { orgId: "org1", domainId: "dom1" } },
				body: { enabled: false },
			},
		);
		expect(output.join("\n")).toContain(
			"Stopped collecting DMARC reports for mail.example.com.",
		);
	});
});
