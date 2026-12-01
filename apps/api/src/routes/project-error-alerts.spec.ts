import { OpenAPIHono } from "@hono/zod-openapi";
import {
	afterAll,
	afterEach,
	beforeAll,
	describe,
	expect,
	test,
	vi,
} from "vitest";

import { db, eq, OrganizationRole, tables } from "@meetploy/db";
import { setEmailProvider } from "@meetploy/email";

import { projectErrorAlertsRoutes } from "./project-error-alerts.js";

import type { ServerTypes } from "@/vars.js";
import type { EmailProvider } from "@meetploy/email";

const testApp = new OpenAPIHono<ServerTypes>();

testApp.use("/*", async (c, next) => {
	const userId = c.req.header("x-test-user-id");
	if (!userId) {
		throw new Error("Missing test user id");
	}
	c.set("user", {
		id: userId,
		name: "Alerts test user",
		email: `${userId}@example.com`,
		emailVerified: true,
		createdAt: new Date(),
		updatedAt: new Date(),
		image: null,
	});
	c.set("session", null);
	await next();
});
testApp.route("/projects", projectErrorAlertsRoutes);

interface SettingsBody {
	config: {
		enabled: boolean;
		dailyLimit: number;
		ignoreRules: { field: string; pattern: string }[];
		email: { enabled: boolean; recipientUserIds: string[] };
		active: boolean;
	};
	recipients: string[];
	usage: { sentToday: number };
	canManage: boolean;
}

describe("project error alerts", () => {
	const key = crypto.randomUUID().slice(0, 8);
	const send = vi.fn().mockResolvedValue({
		messageId: "msg",
		headerMessageId: "<msg>",
	});
	let ownerId: string;
	let developerId: string;
	let outsiderId: string;
	let organizationId: string;
	let projectId: string;

	function request(userId: string, path: string, init: RequestInit = {}) {
		return testApp.request(`/projects/${projectId}${path}`, {
			...init,
			headers: {
				"x-test-user-id": userId,
				"content-type": "application/json",
			},
		});
	}

	function save(userId: string, body: unknown) {
		return request(userId, "/error-alerts", {
			method: "PUT",
			body: JSON.stringify(body),
		});
	}

	const config = {
		enabled: true,
		dailyLimit: 5,
		ignoreRules: [{ field: "message", pattern: "ResizeObserver*" }],
		email: { enabled: true, recipientUserIds: [] as string[] },
	};

	beforeAll(async () => {
		const [owner, developer, outsider] = await db
			.insert(tables.user)
			.values([
				{ email: `alerts-owner-${key}@example.com`, emailVerified: true },
				{ email: `alerts-dev-${key}@example.com`, emailVerified: true },
				{ email: `alerts-outsider-${key}@example.com`, emailVerified: true },
			])
			.returning();
		ownerId = owner.id;
		developerId = developer.id;
		outsiderId = outsider.id;
		const [organization] = await db
			.insert(tables.organization)
			.values({ name: `Alerts ${key}` })
			.returning();
		organizationId = organization.id;
		await db.insert(tables.userOrganization).values([
			{ userId: ownerId, organizationId, role: OrganizationRole.OWNER },
			{ userId: developerId, organizationId, role: OrganizationRole.DEVELOPER },
		]);
		const [project] = await db
			.insert(tables.project)
			.values({
				name: `alerts-${key}`,
				organizationId,
				deploymentUrl: `alerts-api-${key}`,
			})
			.returning();
		projectId = project.id;
		setEmailProvider({ send } as Partial<EmailProvider> as EmailProvider);
	});

	afterEach(() => {
		send.mockClear();
	});

	afterAll(async () => {
		setEmailProvider(null);
		await db
			.delete(tables.organization)
			.where(eq(tables.organization.id, organizationId));
		await db.delete(tables.user).where(eq(tables.user.id, outsiderId));
	});

	test("starts disabled with the owners as recipients", async () => {
		const response = await request(developerId, "/error-alerts");
		expect(response.status).toBe(200);
		const body = (await response.json()) as SettingsBody;
		expect(body.config).toMatchObject({
			enabled: false,
			dailyLimit: 5,
			ignoreRules: [],
			active: false,
		});
		expect(body.recipients).toEqual([`alerts-owner-${key}@example.com`]);
		expect(body.canManage).toBe(false);
	});

	test("hides the project from non-members", async () => {
		expect((await request(outsiderId, "/error-alerts")).status).toBe(404);
	});

	test("only owners and admins change the settings", async () => {
		expect((await save(developerId, config)).status).toBe(403);
		const response = await save(ownerId, config);
		expect(response.status).toBe(200);
		const body = (await response.json()) as SettingsBody;
		expect(body.config.enabled).toBe(true);
		expect(body.config.ignoreRules).toEqual(config.ignoreRules);
		expect(body.canManage).toBe(true);
	});

	test.each([
		["a daily limit above the maximum", { ...config, dailyLimit: 11 }],
		["a daily limit of zero", { ...config, dailyLimit: 0 }],
		[
			"an overlong pattern",
			{
				...config,
				ignoreRules: [{ field: "message", pattern: "x".repeat(201) }],
			},
		],
		[
			"an unknown field",
			{ ...config, ignoreRules: [{ field: "body", pattern: "x" }] },
		],
		[
			"too many rules",
			{
				...config,
				ignoreRules: Array.from({ length: 21 }, (_, index) => ({
					field: "message",
					pattern: `rule ${index}`,
				})),
			},
		],
	])("rejects %s", async (_, body) => {
		expect((await save(ownerId, body)).status).toBe(400);
	});

	test("only emails members of the organization", async () => {
		const outsider = await save(ownerId, {
			...config,
			email: { enabled: true, recipientUserIds: [outsiderId] },
		});
		expect(outsider.status).toBe(400);

		const response = await save(ownerId, {
			...config,
			email: { enabled: true, recipientUserIds: [developerId] },
		});
		const body = (await response.json()) as SettingsBody;
		expect(body.recipients).toEqual([`alerts-dev-${key}@example.com`]);
	});

	test("turning alerts back on forgets the scan position", async () => {
		await db
			.update(tables.projectErrorAlertSettings)
			.set({ baselinedAt: new Date(), scanCursor: new Date() })
			.where(eq(tables.projectErrorAlertSettings.projectId, projectId));
		await save(ownerId, { ...config, enabled: false });
		await save(ownerId, config);
		const settings = await db.query.projectErrorAlertSettings.findFirst({
			where: { projectId },
		});
		expect(settings?.baselinedAt).toBeNull();
		expect(settings?.scanCursor).toBeNull();
	});

	test("a test alert counts toward the daily limit", async () => {
		await save(ownerId, { ...config, dailyLimit: 1 });
		expect(
			(await request(developerId, "/error-alerts/test", { method: "POST" }))
				.status,
		).toBe(403);

		const sent = await request(ownerId, "/error-alerts/test", {
			method: "POST",
		});
		expect(sent.status).toBe(200);
		expect(send).toHaveBeenCalledTimes(1);
		expect(send.mock.calls[0]?.[0]).toMatchObject({
			subject: `[alerts-${key}] Test error alert`,
			html: "",
		});

		const limited = await request(ownerId, "/error-alerts/test", {
			method: "POST",
		});
		expect(limited.status).toBe(429);
		expect(send).toHaveBeenCalledTimes(1);
	});

	test("lists detected errors with whether they were emailed", async () => {
		const channel = await db.query.projectAlertChannel.findFirst({
			where: { projectId },
		});
		const [sent, ignored] = await db
			.insert(tables.projectErrorIssue)
			.values([
				{
					projectId,
					fingerprint: `a-${key}`,
					type: "TypeError",
					value: "boom",
					mechanism: "uncaught",
					firstSeenAt: new Date(),
					lastSeenAt: new Date(),
				},
				{
					projectId,
					fingerprint: `b-${key}`,
					type: "CronExecutionError",
					value: "Cron NIGHTLY_REPORT failed: ResizeObserver loop",
					mechanism: "console",
					source: "cron",
					firstSeenAt: new Date(),
					lastSeenAt: new Date(),
					ignoredBy: "ResizeObserver*",
				},
				{
					projectId,
					fingerprint: `c-${key}`,
					value: "known before",
					mechanism: "console",
					firstSeenAt: new Date(),
					lastSeenAt: new Date(),
					baseline: true,
				},
			])
			.returning();
		await db.insert(tables.projectErrorAlert).values({
			projectId,
			issueId: sent.id,
			channelId: channel!.id,
			status: "rate_limited",
		});

		const response = await request(developerId, "/error-alerts/history");
		const body = (await response.json()) as {
			issues: { id: string; status: string; source: string }[];
		};
		expect(
			Object.fromEntries(body.issues.map((issue) => [issue.id, issue.status])),
		).toEqual({ [sent.id]: "rate_limited", [ignored.id]: "ignored" });
		expect(
			Object.fromEntries(body.issues.map((issue) => [issue.id, issue.source])),
		).toEqual({ [sent.id]: "worker", [ignored.id]: "cron" });
	});
});
