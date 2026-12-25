import { createRoute, OpenAPIHono } from "@hono/zod-openapi";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import { adminMiddleware } from "@/middleware/admin.js";
import { requireUser, usesApiToken } from "@/routes/email.js";

import {
	db,
	EmailAccessStatus,
	EmailDomainKind,
	EmailSuppressionReason,
	eq,
	tables,
} from "@meetploy/db";
import {
	EmailError,
	ensureOrganizationTenant,
	findBlocksAsAdmin,
	liftBlockAsAdmin,
	provisionPlatformDomain,
	subdomainLabelError,
	suggestSubdomainLabel,
} from "@meetploy/email";
import { logger } from "@meetploy/logger";

import type { ServerTypes } from "@/vars.js";
import type { SuppressionLift } from "@meetploy/email";

export const adminEmail = new OpenAPIHono<ServerTypes>();

adminEmail.use("/*", adminMiddleware);

const adminEmailAccessSchema = z.object({
	organizationId: z.string(),
	organizationName: z.string(),
	status: z.nativeEnum(EmailAccessStatus),
	useCase: z.string(),
	reviewNote: z.string().nullable(),
	projectDailyLimit: z.number(),
	organizationDailyLimit: z.number(),
	requestedByEmail: z.string().nullable(),
	createdAt: z.date(),
	reviewedAt: z.date().nullable(),
	platformDomain: z.string().nullable(),
	suggestedSubdomain: z.string(),
});

async function loadAccess(organizationId: string) {
	const access = await db.query.emailAccess.findFirst({
		where: { organizationId: { eq: organizationId } },
		with: { organization: { columns: { name: true } } },
	});
	if (!access) {
		throw new HTTPException(404, { message: "No email access request" });
	}
	return access;
}

async function serialize(
	organizationId: string,
): Promise<z.infer<typeof adminEmailAccessSchema>> {
	const access = await loadAccess(organizationId);
	const [requester, platformDomain] = await Promise.all([
		access.requestedByUserId
			? db.query.user.findFirst({
					where: { id: { eq: access.requestedByUserId } },
					columns: { email: true },
				})
			: null,
		db.query.emailDomain.findFirst({
			where: {
				organizationId: { eq: organizationId },
				kind: EmailDomainKind.PLATFORM,
			},
			columns: { domain: true },
		}),
	]);
	const organizationName = access.organization?.name ?? organizationId;
	return {
		organizationId,
		organizationName,
		status: access.status,
		useCase: access.useCase,
		reviewNote: access.reviewNote,
		projectDailyLimit: access.projectDailyLimit,
		organizationDailyLimit: access.organizationDailyLimit,
		requestedByEmail: requester?.email ?? null,
		createdAt: access.createdAt,
		reviewedAt: access.reviewedAt,
		platformDomain: platformDomain?.domain ?? null,
		suggestedSubdomain: suggestSubdomainLabel(organizationName, organizationId),
	};
}

const listRoute = createRoute({
	method: "get",
	path: "/email/access",
	request: {
		query: z.object({
			status: z.nativeEnum(EmailAccessStatus).optional(),
		}),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({ requests: z.array(adminEmailAccessSchema) }),
				},
			},
			description: "Email access requests, newest first.",
		},
	},
});

adminEmail.openapi(listRoute, async (c) => {
	const { status } = c.req.valid("query");
	const rows = await db.query.emailAccess.findMany({
		where: status ? { status } : undefined,
		orderBy: { createdAt: "desc" },
		limit: 200,
		columns: { organizationId: true },
	});
	return c.json(
		{
			requests: await Promise.all(
				rows.map((row) => serialize(row.organizationId)),
			),
		},
		200,
	);
});

const orgParams = z.object({ organizationId: z.string() });
const accessResponse = {
	200: {
		content: {
			"application/json": {
				schema: z.object({ request: adminEmailAccessSchema }),
			},
		},
		description: "Updated email access.",
	},
};

const approveRoute = createRoute({
	method: "post",
	path: "/email/access/{organizationId}/approve",
	request: {
		params: orgParams,
		body: {
			content: {
				"application/json": {
					schema: z.object({
						subdomain: z.string().trim().toLowerCase().optional(),
						projectDailyLimit: z
							.number()
							.int()
							.min(1)
							.max(1_000_000)
							.optional(),
					}),
				},
			},
		},
	},
	responses: accessResponse,
});

adminEmail.openapi(approveRoute, async (c) => {
	const admin = c.get("user");
	const { organizationId } = c.req.valid("param");
	const { subdomain, projectDailyLimit } = c.req.valid("json");
	const access = await loadAccess(organizationId);

	await ensureOrganizationTenant(organizationId);

	const platformDomain = await db.query.emailDomain.findFirst({
		where: {
			organizationId: { eq: organizationId },
			kind: EmailDomainKind.PLATFORM,
		},
		columns: { id: true },
	});
	if (!platformDomain) {
		const label =
			subdomain ??
			suggestSubdomainLabel(
				access.organization?.name ?? organizationId,
				organizationId,
			);
		const labelError = subdomainLabelError(label);
		if (labelError) {
			throw new EmailError("invalid_domain", labelError);
		}
		await provisionPlatformDomain(organizationId, label);
	}

	await db
		.update(tables.emailAccess)
		.set({
			status: EmailAccessStatus.APPROVED,
			reviewNote: null,
			reviewedAt: new Date(),
			reviewedByUserId: admin?.id ?? null,
			// A fresh window starts at approval, so warnings start over too.
			bounceWarningPercent: null,
			...(projectDailyLimit ? { projectDailyLimit } : {}),
		})
		.where(eq(tables.emailAccess.organizationId, organizationId));

	logger.info("Approved email access", {
		organizationId,
		adminId: admin?.id,
	});
	return c.json({ request: await serialize(organizationId) }, 200);
});

const noteBody = {
	content: {
		"application/json": {
			schema: z.object({ note: z.string().trim().min(1).max(1000) }),
		},
	},
};

function setStatus(
	status: EmailAccessStatus.REJECTED | EmailAccessStatus.SUSPENDED,
) {
	return async (
		organizationId: string,
		note: string,
		adminId: string | null,
	): Promise<void> => {
		await loadAccess(organizationId);
		await db
			.update(tables.emailAccess)
			.set({
				status,
				reviewNote: note,
				reviewedAt: new Date(),
				reviewedByUserId: adminId,
			})
			.where(eq(tables.emailAccess.organizationId, organizationId));
		logger.info("Changed email access", { organizationId, status, adminId });
	};
}

const rejectRoute = createRoute({
	method: "post",
	path: "/email/access/{organizationId}/reject",
	request: { params: orgParams, body: noteBody },
	responses: accessResponse,
});

adminEmail.openapi(rejectRoute, async (c) => {
	const { organizationId } = c.req.valid("param");
	await setStatus(EmailAccessStatus.REJECTED)(
		organizationId,
		c.req.valid("json").note,
		c.get("user")?.id ?? null,
	);
	return c.json({ request: await serialize(organizationId) }, 200);
});

const suspendRoute = createRoute({
	method: "post",
	path: "/email/access/{organizationId}/suspend",
	request: { params: orgParams, body: noteBody },
	responses: accessResponse,
});

adminEmail.openapi(suspendRoute, async (c) => {
	const { organizationId } = c.req.valid("param");
	await setStatus(EmailAccessStatus.SUSPENDED)(
		organizationId,
		c.req.valid("json").note,
		c.get("user")?.id ?? null,
	);
	return c.json({ request: await serialize(organizationId) }, 200);
});

const limitsRoute = createRoute({
	method: "patch",
	path: "/email/access/{organizationId}/limits",
	request: {
		params: orgParams,
		body: {
			content: {
				"application/json": {
					schema: z.object({
						organizationDailyLimit: z.number().int().min(1).max(1_000_000),
					}),
				},
			},
		},
	},
	responses: accessResponse,
});
adminEmail.openapi(limitsRoute, async (c) => {
	const { organizationId } = c.req.valid("param");
	const { organizationDailyLimit } = c.req.valid("json");
	await loadAccess(organizationId);
	await db
		.update(tables.emailAccess)
		.set({ organizationDailyLimit })
		.where(eq(tables.emailAccess.organizationId, organizationId));
	logger.info("Updated organization email limit", {
		organizationId,
		organizationDailyLimit,
		adminId: c.get("user")?.id,
	});
	return c.json({ request: await serialize(organizationId) }, 200);
});

const blockedEmailSchema = z.string().trim().min(1).max(320);

const adminLiftSchema = z.object({
	id: z.string(),
	email: z.string(),
	organizationId: z.string().nullable(),
	projectId: z.string().nullable(),
	userId: z.string().nullable(),
	userEmail: z.string().nullable(),
	admin: z.boolean(),
	viaToken: z.boolean(),
	reason: z.nativeEnum(EmailSuppressionReason),
	detail: z.string().nullable(),
	bounces: z.number(),
	blockedAt: z.date(),
	liftedAt: z.date(),
});

function serializeAdminLift(
	lift: SuppressionLift,
): z.infer<typeof adminLiftSchema> {
	return {
		id: lift.id,
		email: lift.email,
		organizationId: lift.organizationId,
		projectId: lift.projectId,
		userId: lift.userId,
		userEmail: lift.userEmail,
		admin: lift.admin,
		viaToken: lift.viaToken,
		reason: lift.reason,
		detail: lift.detail,
		bounces: lift.bounces,
		blockedAt: lift.blockedAt,
		liftedAt: lift.createdAt,
	};
}

// A POST, so that no access log contains the address.
const searchBlockedRoute = createRoute({
	method: "post",
	path: "/email/blocked/search",
	request: {
		body: {
			content: {
				"application/json": {
					schema: z.object({ email: blockedEmailSchema }),
				},
			},
		},
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						blocks: z.array(
							z.object({
								email: z.string(),
								organizationId: z.string().nullable(),
								organizationName: z.string().nullable(),
								reason: z.nativeEnum(EmailSuppressionReason),
								detail: z.string().nullable(),
								createdAt: z.date(),
								bounces: z.number(),
							}),
						),
						lifts: z.array(adminLiftSchema),
					}),
				},
			},
			description:
				"Every block of an address and its latest 100 lifts. A block without an organization applies to every sender.",
		},
	},
});

adminEmail.openapi(searchBlockedRoute, async (c) => {
	const { blocks, lifts } = await findBlocksAsAdmin(c.req.valid("json").email);
	return c.json(
		{
			blocks: blocks.map(({ id: _id, ...block }) => block),
			lifts: lifts.map(serializeAdminLift),
		},
		200,
	);
});

const liftBlockedRoute = createRoute({
	method: "post",
	path: "/email/blocked/lift",
	request: {
		body: {
			content: {
				"application/json": {
					schema: z.object({
						email: blockedEmailSchema,
						organizationId: z.string().nullable().openapi({
							description:
								"Whose complaint or manual block to lift; null for the platform-wide block.",
						}),
					}),
				},
			},
		},
	},
	responses: {
		200: {
			content: {
				"application/json": { schema: z.object({ lift: adminLiftSchema }) },
			},
			description:
				"Lifts one block of any address, whatever its reason and without waiting time or daily limit.",
		},
	},
});

adminEmail.openapi(liftBlockedRoute, async (c) => {
	const admin = requireUser(c.get("user"));
	const { email, organizationId } = c.req.valid("json");
	const lift = await liftBlockAsAdmin(email, organizationId, {
		userId: admin.id,
		viaToken: usesApiToken(c),
	});
	return c.json({ lift: serializeAdminLift(lift) }, 200);
});

export default adminEmail;
