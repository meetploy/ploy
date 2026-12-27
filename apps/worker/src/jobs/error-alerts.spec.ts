import { randomBytes } from "node:crypto";

import {
	afterAll,
	afterEach,
	beforeEach,
	describe,
	expect,
	test,
	vi,
} from "vitest";

import {
	db,
	DeploymentStatus,
	eq,
	LiveLogLevel,
	OrganizationRole,
	tables,
} from "@meetploy/db";
import { setEmailProvider } from "@meetploy/email";
import { insertProjectFailure, recordProjectFailure } from "@meetploy/tools";

import {
	ERROR_ALERT_BATCH_WINDOW_MS,
	processErrorAlertsJob,
} from "./error-alerts.js";

import type { EmailProvider, OutgoingEmail } from "@meetploy/email";

const MINUTE = 60_000;
const send =
	vi.fn<
		(
			email: OutgoingEmail,
		) => Promise<{ messageId: string; headerMessageId: string }>
	>();
const organizations: string[] = [];

interface Fixture {
	projectId: string;
	deploymentId: string;
	owner: string;
}

async function setup(
	settings: Partial<typeof tables.projectErrorAlertSettings.$inferInsert> = {},
): Promise<Fixture> {
	const suffix = randomBytes(5).toString("hex");
	const [organization] = await db
		.insert(tables.organization)
		.values({ name: `Alerts ${suffix}` })
		.returning();
	organizations.push(organization.id);
	const owner = `owner-${suffix}@example.com`;
	const [user] = await db
		.insert(tables.user)
		.values({ email: owner, name: "Owner", emailVerified: true })
		.returning();
	await db.insert(tables.userOrganization).values({
		userId: user.id,
		organizationId: organization.id,
		role: OrganizationRole.OWNER,
	});
	const deploymentId = `dep-${suffix}`;
	const [project] = await db
		.insert(tables.project)
		.values({
			name: `alerts-${suffix}`,
			organizationId: organization.id,
			deploymentUrl: `alerts-${suffix}.example.test`,
			latestDeploymentId: deploymentId,
		})
		.returning();
	await db.insert(tables.projectErrorAlertSettings).values({
		projectId: project.id,
		enabled: true,
		baselinedAt: new Date(Date.now() - 60 * MINUTE),
		scanCursor: new Date(Date.now() - 10 * MINUTE),
		...settings,
	});
	await db.insert(tables.projectAlertChannel).values({
		projectId: project.id,
		type: "email",
		config: { recipientUserIds: [] },
	});
	return { projectId: project.id, deploymentId, owner };
}

async function logError(
	fixture: Fixture,
	message: string,
	timestamp = new Date(),
	path = "/checkout",
) {
	await db.insert(tables.liveLog).values({
		deploymentId: fixture.deploymentId,
		requestUrl: `https://app.example.test${path}`,
		level: LiveLogLevel.ERROR,
		message: { message },
		timestamp,
	});
}

function thrown(name: string, fn: string) {
	return `${name}: ${fn} failed\n    at ${fn} (src/app.ts:10:5)`;
}

async function alertsOf(fixture: Fixture) {
	return await db.query.projectErrorAlert.findMany({
		where: { projectId: fixture.projectId },
		with: { issue: true },
	});
}

async function usageOf(fixture: Fixture) {
	const channel = await db.query.projectAlertChannel.findFirst({
		where: { projectId: fixture.projectId },
	});
	const rows = await db.query.projectAlertUsage.findMany({
		where: { channelId: channel!.id },
	});
	return rows.reduce((sum, row) => sum + row.sent, 0);
}

function sentTexts(fixture: Fixture) {
	return send.mock.calls
		.map(([email]) => email)
		.filter((email) => email.tags.project === fixture.projectId);
}

/** Detects, then runs again once the batch window has passed. */
async function detectAndDeliver(at: Date) {
	await processErrorAlertsJob(at);
	await processErrorAlertsJob(
		new Date(at.getTime() + ERROR_ALERT_BATCH_WINDOW_MS + 1000),
	);
}

beforeEach(async () => {
	send.mockReset();
	send.mockResolvedValue({ messageId: "msg", headerMessageId: "<msg>" });
	setEmailProvider({ send } as Partial<EmailProvider> as EmailProvider);
	// Projects of earlier tests stay enabled; keep their alerts out of the way.
	await db
		.update(tables.projectErrorAlertSettings)
		.set({ enabled: false })
		.where(eq(tables.projectErrorAlertSettings.enabled, true));
});

afterEach(() => {
	setEmailProvider(null);
});

afterAll(async () => {
	for (const id of organizations) {
		await db.delete(tables.organization).where(eq(tables.organization.id, id));
	}
});

describe("error alerts job", () => {
	test("treats errors that existed before alerts were enabled as known", async () => {
		const fixture = await setup({ baselinedAt: null, scanCursor: null });
		const now = new Date();
		await logError(
			fixture,
			thrown("TypeError", "known"),
			new Date(now.getTime() - 5 * MINUTE),
		);

		await processErrorAlertsJob(now);
		const [known] = await db.query.projectErrorIssue.findMany({
			where: { projectId: fixture.projectId },
		});
		expect(known?.baseline).toBe(true);
		expect(await alertsOf(fixture)).toHaveLength(0);

		await logError(
			fixture,
			thrown("TypeError", "known"),
			new Date(now.getTime() + 10_000),
		);
		await logError(
			fixture,
			thrown("RangeError", "fresh"),
			new Date(now.getTime() + 10_000),
		);
		await detectAndDeliver(new Date(now.getTime() + MINUTE));

		const alerts = await alertsOf(fixture);
		expect(alerts.map((alert) => alert.issue?.type)).toEqual(["RangeError"]);
		expect(alerts[0]?.status).toBe("sent");
		const emails = sentTexts(fixture);
		expect(emails).toHaveLength(1);
		expect(emails[0]?.to).toEqual([fixture.owner]);
		expect(emails[0]?.subject).toContain("New error: RangeError: fresh failed");
		expect(emails[0]?.html).toBe("");
	});

	test("notifies once per issue, however often it recurs", async () => {
		const fixture = await setup();
		const now = new Date();
		await logError(fixture, thrown("TypeError", "recurring"), now);
		await detectAndDeliver(now);

		for (let minute = 4; minute <= 12; minute += 4) {
			const at = new Date(now.getTime() + minute * MINUTE);
			await logError(fixture, thrown("TypeError", "recurring"), at);
			await detectAndDeliver(at);
		}

		expect(sentTexts(fixture)).toHaveLength(1);
		expect(await alertsOf(fixture)).toHaveLength(1);
		const issues = await db.query.projectErrorIssue.findMany({
			where: { projectId: fixture.projectId },
		});
		expect(issues).toHaveLength(1);
		expect(issues[0].lastSeenAt.getTime()).toBeGreaterThan(now.getTime());
	});

	test("names no sensitive value from an exception stored before it was hidden", async () => {
		const fixture = await setup();
		const now = new Date();
		const text = "Invalid URL: /x?token=hunter2&page=2";
		await db.insert(tables.liveLog).values({
			deploymentId: fixture.deploymentId,
			requestUrl: "https://app.example.test//x?token=hunter2",
			level: LiveLogLevel.ERROR,
			message: { message: `TypeError ${text}     at load (src/app.ts:1:2)` },
			metadata: {
				source: "worker",
				exception: { name: "TypeError", message: text, hasStack: true },
			},
			timestamp: now,
		});
		await detectAndDeliver(now);

		const [alert] = await alertsOf(fixture);
		expect(alert?.issue).toMatchObject({
			value: "Invalid URL: /x?token=REDACTED&page=2",
			path: "//x",
		});
		expect(sentTexts(fixture)).toHaveLength(1);
		expect(JSON.stringify(sentTexts(fixture))).not.toContain("hunter2");
	});

	test("waits for the batch window and sends several new errors as one digest", async () => {
		const fixture = await setup();
		const now = new Date();
		for (let index = 0; index < 12; index++) {
			await logError(fixture, thrown("TypeError", `handler${index}`), now);
		}

		await processErrorAlertsJob(now);
		expect(sentTexts(fixture)).toHaveLength(0);

		await processErrorAlertsJob(
			new Date(now.getTime() + ERROR_ALERT_BATCH_WINDOW_MS + 1000),
		);
		const emails = sentTexts(fixture);
		expect(emails).toHaveLength(1);
		expect(emails[0]?.subject).toContain("12 new errors");
		expect(emails[0]?.text).toContain("…and 2 more new errors.");
		expect(await usageOf(fixture)).toBe(1);
	});

	test("never exceeds the daily limit and reports what it held back", async () => {
		// Every round has to fall on the same UTC day.
		const start = new Date();
		if (start.getUTCHours() === 23) {
			start.setUTCHours(24, 30, 0, 0);
		}
		const fixture = await setup({
			dailyLimit: 2,
			scanCursor: new Date(start.getTime() - 10 * MINUTE),
		});

		for (let round = 0; round < 3; round++) {
			const at = new Date(start.getTime() + round * 4 * MINUTE);
			await logError(fixture, thrown("TypeError", `round${round}`), at);
			await detectAndDeliver(at);
		}

		let emails = sentTexts(fixture);
		expect(emails).toHaveLength(2);
		expect(emails[1]?.text).toContain("This is alert 2 of 2 today.");
		expect(await usageOf(fixture)).toBe(2);
		const limited = (await alertsOf(fixture)).filter(
			(alert) => alert.status === "rate_limited",
		);
		expect(limited.map((alert) => alert.issue?.value)).toEqual([
			"round2 failed",
		]);

		const tomorrow = new Date(start.getTime() + 24 * 60 * MINUTE);
		await db
			.update(tables.projectErrorAlertSettings)
			.set({ scanCursor: new Date(tomorrow.getTime() - 5 * MINUTE) })
			.where(eq(tables.projectErrorAlertSettings.projectId, fixture.projectId));
		await logError(fixture, thrown("TypeError", "nextDay"), tomorrow);
		await detectAndDeliver(tomorrow);

		emails = sentTexts(fixture);
		expect(emails).toHaveLength(3);
		expect(emails[2]?.text).toContain(
			"1 other new error was not emailed because the daily alert limit was reached.",
		);
	});

	test("ignore rules keep matching errors out of alerts", async () => {
		const fixture = await setup({
			ignoreRules: [
				{ field: "message", pattern: "resizeobserver*exceeded" },
				{ field: "path", pattern: "/health*" },
			],
		});
		const now = new Date();
		await logError(fixture, "Error: ResizeObserver loop limit exceeded", now);
		await logError(fixture, thrown("TypeError", "probe"), now, "/healthz");
		await logError(fixture, thrown("TypeError", "real"), now);
		await detectAndDeliver(now);

		const issues = await db.query.projectErrorIssue.findMany({
			where: { projectId: fixture.projectId },
		});
		expect(
			issues
				.filter((issue) => issue.ignoredBy)
				.map((issue) => issue.ignoredBy)
				.sort(),
		).toEqual(["/health*", "resizeobserver*exceeded"]);
		const alerts = await alertsOf(fixture);
		expect(alerts.map((alert) => alert.issue?.value)).toEqual(["real failed"]);
		expect(sentTexts(fixture)).toHaveLength(1);
	});

	test("retries a rejected send without using up the daily limit", async () => {
		const fixture = await setup();
		const now = new Date();
		send.mockRejectedValueOnce(
			Object.assign(new Error("Service unavailable"), {
				$metadata: { httpStatusCode: 503 },
			}),
		);
		await logError(fixture, thrown("TypeError", "flaky"), now);
		await detectAndDeliver(now);

		let [alert] = await alertsOf(fixture);
		expect(alert?.status).toBe("pending");
		expect(alert?.attempts).toBe(1);
		expect(await usageOf(fixture)).toBe(0);

		await processErrorAlertsJob(new Date(now.getTime() + 5 * MINUTE));
		[alert] = await alertsOf(fixture);
		expect(alert?.status).toBe("sent");
		expect(send).toHaveBeenCalledTimes(2);
		expect(await usageOf(fixture)).toBe(1);
	});

	test("does not resend when a send may have been delivered", async () => {
		const fixture = await setup();
		const now = new Date();
		send.mockRejectedValueOnce(new Error("socket hang up"));
		await logError(fixture, thrown("TypeError", "uncertain"), now);
		await detectAndDeliver(now);
		await processErrorAlertsJob(new Date(now.getTime() + 30 * MINUTE));

		const [alert] = await alertsOf(fixture);
		expect(alert?.status).toBe("failed");
		expect(alert?.lastError).toBe("send_uncertain");
		expect(send).toHaveBeenCalledTimes(1);
		expect(await usageOf(fixture)).toBe(1);
	});

	test("overlapping runs send a new error once", async () => {
		const fixture = await setup();
		const now = new Date();
		await logError(fixture, thrown("TypeError", "raced"), now);
		await Promise.all([processErrorAlertsJob(now), processErrorAlertsJob(now)]);
		expect(await alertsOf(fixture)).toHaveLength(1);

		const later = new Date(now.getTime() + ERROR_ALERT_BATCH_WINDOW_MS + 1000);
		await Promise.all([
			processErrorAlertsJob(later),
			processErrorAlertsJob(later),
			processErrorAlertsJob(later),
		]);
		expect(sentTexts(fixture)).toHaveLength(1);
		expect(await usageOf(fixture)).toBe(1);
	});
});

describe("error alerts for work outside requests", () => {
	async function cronFailure(fixture: Fixture, binding: string, error: string) {
		await recordProjectFailure({
			projectId: fixture.projectId,
			source: "cron",
			type: "CronExecutionError",
			subject: binding,
			summary: `Cron ${binding} failed`,
			error,
			requestUrl: `/_ploy/cron/${binding}`,
		});
	}

	async function issuesOf(fixture: Fixture) {
		return await db.query.projectErrorIssue.findMany({
			where: { projectId: fixture.projectId },
			orderBy: { value: "asc" },
		});
	}

	test("groups failed cron runs by binding and error, once each", async () => {
		const fixture = await setup();
		const missing =
			"No scheduled handler found in this deployment. Export a scheduled(event, env, ctx) handler to process cron triggers.";
		await cronFailure(fixture, "NIGHTLY_REPORT", missing);
		await cronFailure(fixture, "NIGHTLY_REPORT", missing);
		await cronFailure(fixture, "CLEANUP", missing);
		await detectAndDeliver(new Date());

		const issues = await issuesOf(fixture);
		expect(
			issues.map((issue) => [issue.source, issue.type, issue.path]),
		).toEqual([
			["cron", "CronExecutionError", "/_ploy/cron/CLEANUP"],
			["cron", "CronExecutionError", "/_ploy/cron/NIGHTLY_REPORT"],
		]);
		expect(issues[1]?.value).toBe(`Cron NIGHTLY_REPORT failed: ${missing}`);
		const [email] = sentTexts(fixture);
		expect(email?.text).toContain("Cron NIGHTLY_REPORT failed");
		expect(email?.text).toContain("source Cron jobs");

		await cronFailure(fixture, "NIGHTLY_REPORT", missing);
		await detectAndDeliver(new Date(Date.now() + 5 * MINUTE));
		expect(await issuesOf(fixture)).toHaveLength(2);
		expect(sentTexts(fixture)).toHaveLength(1);
	});

	async function cutOffRun(fixture: Fixture, run: string, at?: Date) {
		await insertProjectFailure(
			{
				projectId: fixture.projectId,
				source: "cron",
				type: "CronExecutionError",
				subject: "NIGHTLY",
				occurrence: run,
				summary: "Cron NIGHTLY failed",
				error: `Cut off. The job runs again at its next scheduled time, 2026-03-1${run} 03:00 UTC.`,
				requestUrl: "/_ploy/cron/NIGHTLY",
			},
			db,
			at,
		);
	}

	test("sends one email for every cron run that was cut off", async () => {
		const fixture = await setup();
		const now = new Date();
		await cutOffRun(fixture, "1", now);
		await detectAndDeliver(now);
		await detectAndDeliver(new Date(now.getTime() + 5 * MINUTE));
		expect(sentTexts(fixture)).toHaveLength(1);

		const later = new Date(now.getTime() + 30 * MINUTE);
		await cutOffRun(fixture, "2", later);
		await detectAndDeliver(later);
		await detectAndDeliver(new Date(later.getTime() + 5 * MINUTE));

		const emails = sentTexts(fixture);
		expect(emails).toHaveLength(2);
		expect(emails[0]?.text).toContain("2026-03-11 03:00 UTC");
		expect(emails[1]?.text).toContain("2026-03-12 03:00 UTC");
	});

	test("holds back emails for cut-off cron runs as the project asked", async () => {
		const now = new Date();
		const off = await setup({ enabled: false });
		const ignored = await setup({
			ignoreRules: [{ field: "message", pattern: "NIGHTLY" }],
		});
		const limited = await setup({ dailyLimit: 1 });
		for (const fixture of [off, ignored, limited]) {
			await cutOffRun(fixture, "1", now);
		}
		await detectAndDeliver(now);
		const later = new Date(now.getTime() + 5 * MINUTE);
		await cutOffRun(limited, "2", later);
		await detectAndDeliver(later);

		expect(sentTexts(off)).toHaveLength(0);
		expect(sentTexts(ignored)).toHaveLength(0);
		expect(sentTexts(limited)).toHaveLength(
			later.getUTCDate() === now.getUTCDate() ? 1 : 2,
		);
	});

	test("never bills a failure Ploy logged", async () => {
		const fixture = await setup();
		await cronFailure(fixture, "NIGHTLY_REPORT", "boom");
		const [row] = await db.query.liveLog.findMany({
			where: { deploymentId: fixture.deploymentId },
		});
		expect(row?.billedAt).not.toBeNull();
		expect(row?.metadata).toMatchObject({
			source: "cron",
			issueKey: "cron:NIGHTLY_REPORT",
		});
	});

	test("alerts on an inbound email the worker failed to handle", async () => {
		const fixture = await setup();
		// The row email-inbound's recordInboundFailure writes.
		await db.insert(tables.liveLog).values({
			deploymentId: fixture.deploymentId,
			requestUrl: "/_ploy/email/trigger",
			level: LiveLogLevel.ERROR,
			message: {
				message: "EmailDeliveryError: Handler returned 500: TypeError: boom",
			},
			metadata: { source: "email", projectId: fixture.projectId },
			traceId: "inbound-1",
		});
		await detectAndDeliver(new Date());

		const [issue] = await issuesOf(fixture);
		expect(issue?.source).toBe("email");
		expect(issue?.type).toBe("EmailDeliveryError");
		expect(sentTexts(fixture)).toHaveLength(1);
	});

	test("alerts on a failed deploy, but not a successful one", async () => {
		const fixture = await setup();
		const now = new Date();
		const deployment = (
			status: DeploymentStatus,
			errorMessage: string | null,
		) => ({
			projectId: fixture.projectId,
			commitSha: randomBytes(20).toString("hex"),
			url: `${randomBytes(6).toString("hex")}.example.test`,
			branch: "main",
			status,
			errorMessage,
			completedAt: now,
		});
		await db
			.insert(tables.deployment)
			.values([
				deployment(
					DeploymentStatus.FAILURE,
					"Failed to bundle Ploy handlers from src/handlers.ts, which this deployment needs because ploy.yaml declares cron",
				),
				deployment(DeploymentStatus.SUCCESS, null),
			]);
		await detectAndDeliver(now);

		const issues = await issuesOf(fixture);
		expect(issues.map((issue) => [issue.source, issue.type])).toEqual([
			["deploy", "DeploymentError"],
		]);
		expect(issues[0]?.value).toContain(
			"Deploy of main failed: Failed to bundle Ploy handlers",
		);
		expect(sentTexts(fixture)).toHaveLength(1);
	});

	test("ignore rules apply to failures Ploy logged", async () => {
		const fixture = await setup({
			ignoreRules: [{ field: "path", pattern: "/_ploy/cron/NOISY" }],
		});
		await cronFailure(fixture, "NOISY", "boom");
		await detectAndDeliver(new Date());
		const [issue] = await issuesOf(fixture);
		expect(issue?.ignoredBy).toBe("/_ploy/cron/NOISY");
		expect(sentTexts(fixture)).toHaveLength(0);
	});
});
