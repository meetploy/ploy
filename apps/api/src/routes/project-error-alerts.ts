import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import { HTTPException } from "hono/http-exception";

import { verifyProjectAccess } from "@/lib/project-access.js";
import { assertOrganizationManager } from "@/middleware/organization-role.js";

import { db, eq, tables } from "@meetploy/db";
import {
	errorAlertRecipients,
	errorAlertsSentToday,
	isDefinitiveSendFailure,
	releaseErrorAlertSend,
	reserveErrorAlertSend,
	sendErrorAlertEmail,
} from "@meetploy/email";
import { logger } from "@meetploy/logger";
import {
	canManageOrganization,
	DEFAULT_ERROR_ALERT_DAILY_LIMIT,
	ERROR_ALERT_IGNORE_FIELDS,
	ERROR_ALERT_SOURCES,
	errorAlertDayResetsAt,
	MAX_ERROR_ALERT_DAILY_LIMIT,
	MAX_ERROR_ALERT_IGNORE_RULES,
	MAX_ERROR_ALERT_PATTERN_LENGTH,
	MAX_ERROR_ALERT_RECIPIENTS,
} from "@meetploy/shared";

import type { ServerTypes } from "@/vars.js";

export const projectErrorAlertsRoutes = new OpenAPIHono<ServerTypes>();

const params = z.object({ id: z.string() });

const ignoreRuleSchema = z.object({
	field: z.enum(ERROR_ALERT_IGNORE_FIELDS),
	pattern: z.string().trim().min(1).max(MAX_ERROR_ALERT_PATTERN_LENGTH),
});

const configSchema = z.object({
	enabled: z.boolean(),
	dailyLimit: z.number().int().min(1).max(MAX_ERROR_ALERT_DAILY_LIMIT),
	ignoreRules: z.array(ignoreRuleSchema).max(MAX_ERROR_ALERT_IGNORE_RULES),
	email: z.object({
		enabled: z.boolean(),
		// Organization members; empty sends to the organization's owners.
		recipientUserIds: z
			.array(z.string().min(1))
			.max(MAX_ERROR_ALERT_RECIPIENTS),
	}),
});

const errorAlertSettingsSchema = z.object({
	config: configSchema.extend({
		// False until the first scan has recorded the errors that already existed.
		active: z.boolean(),
	}),
	recipients: z.array(z.string()),
	members: z.array(
		z.object({
			userId: z.string(),
			name: z.string(),
			email: z.string(),
			role: z.string(),
		}),
	),
	usage: z.object({ sentToday: z.number(), resetsAt: z.string() }),
	limits: z.object({
		defaultDailyLimit: z.number(),
		maxDailyLimit: z.number(),
		maxIgnoreRules: z.number(),
		maxPatternLength: z.number(),
		maxRecipients: z.number(),
	}),
	canManage: z.boolean(),
});

const alertStatusSchema = z.enum([
	"pending",
	"sending",
	"sent",
	"rate_limited",
	"failed",
	"ignored",
	"not_sent",
]);

const historyItemSchema = z.object({
	id: z.string(),
	fingerprint: z.string(),
	type: z.string().nullable(),
	value: z.string(),
	context: z.string().nullable(),
	culprit: z.string().nullable(),
	path: z.string().nullable(),
	// What raised it: the app's own code, or a cron run, workflow, queue
	// message, inbound email, auth hook or deploy that failed.
	source: z.enum(ERROR_ALERT_SOURCES),
	detectedAt: z.string(),
	firstSeenAt: z.string(),
	lastSeenAt: z.string(),
	status: alertStatusSchema,
	ignoredBy: z.string().nullable(),
	sentAt: z.string().nullable(),
});

const errorResponse = {
	description: "The request was refused",
	content: {
		"application/json": { schema: z.object({ message: z.string() }) },
	},
};

function requireUser(user: { id: string } | null | undefined) {
	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}
	return user;
}

async function emailChannel(projectId: string) {
	return await db.query.projectAlertChannel.findFirst({
		where: { projectId, type: "email" },
		orderBy: { createdAt: "asc" },
	});
}

async function organizationMembers(organizationId: string) {
	const memberships = await db.query.userOrganization.findMany({
		where: { organizationId },
		columns: { userId: true, role: true },
	});
	if (!memberships.length) {
		return [];
	}
	const users = await db.query.user.findMany({
		where: { id: { in: memberships.map((member) => member.userId) } },
		columns: { id: true, name: true, email: true },
	});
	const roles = new Map(
		memberships.map((member) => [member.userId, member.role]),
	);
	return users
		.map((user) => ({
			userId: user.id,
			name: user.name ?? "",
			email: user.email,
			role: roles.get(user.id) ?? "member",
		}))
		.sort((a, b) => a.email.localeCompare(b.email));
}

async function readSettings(
	projectId: string,
	organizationId: string,
	role: string | null,
) {
	const [settings, channel, members] = await Promise.all([
		db.query.projectErrorAlertSettings.findFirst({ where: { projectId } }),
		emailChannel(projectId),
		organizationMembers(organizationId),
	]);
	const now = new Date();
	const emailConfig = channel?.config ?? { recipientUserIds: [] };
	return {
		config: {
			enabled: settings?.enabled ?? false,
			dailyLimit: settings?.dailyLimit ?? DEFAULT_ERROR_ALERT_DAILY_LIMIT,
			ignoreRules: settings?.ignoreRules ?? [],
			email: {
				enabled: channel?.enabled ?? true,
				recipientUserIds: emailConfig.recipientUserIds,
			},
			active: Boolean(settings?.enabled && settings.baselinedAt),
		},
		recipients: await errorAlertRecipients(organizationId, emailConfig),
		members,
		usage: {
			sentToday: channel ? await errorAlertsSentToday(channel.id, now) : 0,
			resetsAt: errorAlertDayResetsAt(now).toISOString(),
		},
		limits: {
			defaultDailyLimit: DEFAULT_ERROR_ALERT_DAILY_LIMIT,
			maxDailyLimit: MAX_ERROR_ALERT_DAILY_LIMIT,
			maxIgnoreRules: MAX_ERROR_ALERT_IGNORE_RULES,
			maxPatternLength: MAX_ERROR_ALERT_PATTERN_LENGTH,
			maxRecipients: MAX_ERROR_ALERT_RECIPIENTS,
		},
		canManage: canManageOrganization(role),
	};
}

async function memberRole(userId: string, organizationId: string) {
	const membership = await db.query.userOrganization.findFirst({
		where: { userId, organizationId },
		columns: { role: true },
	});
	return membership?.role ?? null;
}

const getSettingsRoute = createRoute({
	method: "get",
	path: "/{id}/error-alerts",
	request: { params },
	responses: {
		200: {
			content: { "application/json": { schema: errorAlertSettingsSchema } },
			description:
				"The project's error alert settings, who they notify, and today's usage",
		},
		404: errorResponse,
	},
});

projectErrorAlertsRoutes.openapi(getSettingsRoute, async (c) => {
	const user = requireUser(c.get("user"));
	const { id } = c.req.valid("param");
	const access = await verifyProjectAccess(user.id, id);
	return c.json(
		await readSettings(
			id,
			access.organizationId,
			await memberRole(user.id, access.organizationId),
		),
		200,
	);
});

const updateSettingsRoute = createRoute({
	method: "put",
	path: "/{id}/error-alerts",
	request: {
		params,
		body: { content: { "application/json": { schema: configSchema } } },
	},
	responses: {
		200: {
			content: { "application/json": { schema: errorAlertSettingsSchema } },
			description: "The updated error alert settings",
		},
		400: errorResponse,
		403: errorResponse,
		404: errorResponse,
	},
});

projectErrorAlertsRoutes.openapi(updateSettingsRoute, async (c) => {
	const user = requireUser(c.get("user"));
	const { id } = c.req.valid("param");
	const body = c.req.valid("json");
	const access = await verifyProjectAccess(user.id, id);
	const membership = await assertOrganizationManager(
		user.id,
		access.organizationId,
	);

	const recipientUserIds = [...new Set(body.email.recipientUserIds)];
	if (recipientUserIds.length) {
		const members = await db.query.userOrganization.findMany({
			where: {
				organizationId: access.organizationId,
				userId: { in: recipientUserIds },
			},
			columns: { userId: true },
		});
		if (members.length !== recipientUserIds.length) {
			throw new HTTPException(400, {
				message: "Recipients must be members of the organization",
			});
		}
	}

	const existing = await db.query.projectErrorAlertSettings.findFirst({
		where: { projectId: id },
	});
	const values = {
		enabled: body.enabled,
		dailyLimit: body.dailyLimit,
		ignoreRules: body.ignoreRules,
	};
	if (!existing) {
		await db
			.insert(tables.projectErrorAlertSettings)
			.values({ projectId: id, ...values })
			.onConflictDoNothing();
	} else {
		// Turning alerts on again records the errors that exist at that moment
		// as known, so only errors from then on are reported.
		const restarting = body.enabled && !existing.enabled;
		await db
			.update(tables.projectErrorAlertSettings)
			.set(
				restarting
					? { ...values, baselinedAt: null, scanCursor: null }
					: values,
			)
			.where(eq(tables.projectErrorAlertSettings.id, existing.id));
	}

	const channel = await emailChannel(id);
	const config = { recipientUserIds };
	if (channel) {
		await db
			.update(tables.projectAlertChannel)
			.set({ enabled: body.email.enabled, config })
			.where(eq(tables.projectAlertChannel.id, channel.id));
	} else {
		await db.insert(tables.projectAlertChannel).values({
			projectId: id,
			type: "email",
			enabled: body.email.enabled,
			config,
		});
	}

	return c.json(
		await readSettings(id, access.organizationId, membership.role),
		200,
	);
});

const historyRoute = createRoute({
	method: "get",
	path: "/{id}/error-alerts/history",
	request: {
		params,
		query: z.object({
			limit: z.coerce.number().int().min(1).max(200).default(50),
		}),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({ issues: z.array(historyItemSchema) }),
				},
			},
			description:
				"New errors detected since alerts were turned on and whether each was emailed, newest first",
		},
		404: errorResponse,
	},
});

projectErrorAlertsRoutes.openapi(historyRoute, async (c) => {
	const user = requireUser(c.get("user"));
	const { id } = c.req.valid("param");
	const { limit } = c.req.valid("query");
	await verifyProjectAccess(user.id, id);

	const issues = await db.query.projectErrorIssue.findMany({
		where: { projectId: id, baseline: false },
		with: { alerts: { columns: { status: true, sentAt: true } } },
		orderBy: { createdAt: "desc" },
		limit,
	});

	return c.json(
		{
			issues: issues.map((issue) => {
				const alert =
					issue.alerts.find((candidate) => candidate.status === "sent") ??
					issue.alerts[0];
				return {
					id: issue.id,
					fingerprint: issue.fingerprint,
					type: issue.type,
					value: issue.value,
					context: issue.context,
					culprit: issue.culprit,
					path: issue.path,
					source: issue.source,
					detectedAt: issue.createdAt.toISOString(),
					firstSeenAt: issue.firstSeenAt.toISOString(),
					lastSeenAt: issue.lastSeenAt.toISOString(),
					status: issue.ignoredBy
						? ("ignored" as const)
						: (alert?.status ?? ("not_sent" as const)),
					ignoredBy: issue.ignoredBy,
					sentAt: alert?.sentAt?.toISOString() ?? null,
				};
			}),
		},
		200,
	);
});

const testRoute = createRoute({
	method: "post",
	path: "/{id}/error-alerts/test",
	request: { params },
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						recipients: z.array(z.string()),
						sentToday: z.number(),
						dailyLimit: z.number(),
					}),
				},
			},
			description:
				"A test alert was sent to the email recipients; it counts toward the daily limit",
		},
		400: errorResponse,
		403: errorResponse,
		404: errorResponse,
		429: errorResponse,
		502: errorResponse,
	},
});

projectErrorAlertsRoutes.openapi(testRoute, async (c) => {
	const user = requireUser(c.get("user"));
	const { id } = c.req.valid("param");
	const access = await verifyProjectAccess(user.id, id);
	await assertOrganizationManager(user.id, access.organizationId);

	const [settings, channel, project] = await Promise.all([
		db.query.projectErrorAlertSettings.findFirst({ where: { projectId: id } }),
		emailChannel(id),
		db.query.project.findFirst({
			where: { id },
			columns: { name: true },
		}),
	]);
	if (!settings || !channel || !project) {
		throw new HTTPException(400, {
			message: "Save the alert settings before sending a test alert",
		});
	}

	const recipients = await errorAlertRecipients(
		access.organizationId,
		channel.config,
	);
	if (!recipients.length) {
		throw new HTTPException(400, {
			message: "No recipient has a verified email address",
		});
	}

	const now = new Date();
	const reservation = await reserveErrorAlertSend(
		channel.id,
		settings.dailyLimit,
		now,
	);
	if (!reservation) {
		throw new HTTPException(429, {
			message: `The daily limit of ${settings.dailyLimit} alerts is used up; it resets at 00:00 UTC`,
		});
	}

	try {
		await sendErrorAlertEmail(
			{
				organizationId: access.organizationId,
				projectId: id,
				projectName: project.name,
				issues: [
					{
						type: "Error",
						value: "This is a test alert",
						context: null,
						culprit: "handler (index.js:1)",
						path: "/",
						firstSeenAt: now,
					},
				],
				suppressedCount: 0,
				sentToday: reservation.sent,
				dailyLimit: settings.dailyLimit,
				test: true,
			},
			recipients,
		);
	} catch (error) {
		if (isDefinitiveSendFailure(error)) {
			await releaseErrorAlertSend(channel.id, reservation.day);
		}
		logger.warn("Test error alert not sent", { projectId: id });
		throw new HTTPException(502, {
			message: "The test alert could not be sent",
		});
	}

	return c.json(
		{
			recipients,
			sentToday: reservation.sent,
			dailyLimit: settings.dailyLimit,
		},
		200,
	);
});

export default projectErrorAlertsRoutes;
