import { createRoute, OpenAPIHono } from "@hono/zod-openapi";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import {
	assertOrganizationManager,
	requireOrgRoleForMutations,
} from "@/middleware/organization-role.js";

import {
	and,
	db,
	EmailAccessStatus,
	EmailDmarcPolicy,
	EmailDomainKind,
	EmailDomainStatus,
	EmailInboundStatus,
	EmailMessageStatus,
	EmailPurpose,
	EmailSuppressionReason,
	eq,
	gte,
	inArray,
	isNotNull,
	OrganizationStatus,
	sql,
	tables,
} from "@meetploy/db";
import {
	addCustomDomain,
	emailDomainDmarc,
	emailDomainDnsRecords,
	emailDomainVerification,
	EmailError,
	findManagedDnsDomain,
	getEmailReputation,
	inboundRetryState,
	isReceivingDomain,
	liftOwnBlock,
	listBlockedAddresses,
	listSuppressionLifts,
	normalizeDomain,
	refreshEmailDomain,
	removeEmailDomain,
	restorePloyDmarc,
	setEmailDomainDmarcPolicy,
	setEmailDomainReceiving,
	storedRecordChecks,
} from "@meetploy/email";
import { EMAIL_INBOUND_MANUAL_RETRIES } from "@meetploy/shared";

import type { ServerTypes } from "@/vars.js";
import type { EmailDomainRow, SuppressionLift } from "@meetploy/email";
import type { Context } from "hono";

export const email = new OpenAPIHono<ServerTypes>();
email.use("/:orgId/email/*", requireOrgRoleForMutations());

const dnsRecordSchema = z.object({
	purpose: z.enum([
		"dkim",
		"mail_from_mx",
		"mail_from_spf",
		"dmarc",
		"inbound_mx",
	]),
	type: z.enum(["CNAME", "MX", "TXT"]),
	name: z.string(),
	value: z.string(),
	priority: z.number().nullable(),
	optional: z.boolean(),
	check: z
		.object({
			status: z.enum(["ok", "missing", "mismatch"]),
			found: z.array(z.string()),
			hint: z.string().nullable(),
		})
		.optional(),
});

const dmarcPolicySchema = z.enum(["none", "quarantine", "reject"]);

const dmarcPolicySettingSchema = z.nativeEnum(EmailDmarcPolicy).openapi({
	description:
		"auto (default): reject when the domain's Ploy DNS zone shows no mail senders other than Ploy, none otherwise. none, quarantine and reject are written as set.",
});

const emailDmarcSenderSchema = z.object({
	kind: z.enum(["spf", "dkim", "mx", "subdomain_spf", "subdomain_cname"]),
	/** Fully qualified record name. */
	name: z.string(),
	value: z.string(),
	/** The part of the record that authorizes the sender. */
	detail: z.string(),
	/** The service the record belongs to, when recognized. */
	service: z.string().nullable(),
});

const emailDomainDmarcSchema = z.object({
	setting: dmarcPolicySettingSchema,
	/** The policy Ploy writes on Ploy DNS, or suggests elsewhere. */
	policy: dmarcPolicySchema,
	/**
	 * ploy: Ploy writes the record. customer: the customer's own record in Ploy
	 * DNS is in effect. external: the domain is not on Ploy DNS.
	 */
	owner: z.enum(["ploy", "customer", "external"]),
	/** The DMARC record in effect in the Ploy DNS zone. */
	record: z.string().nullable(),
	recordPolicy: dmarcPolicySchema.nullable(),
	/** Other mail senders in the zone; null when Ploy does not host it. */
	otherSenders: z.array(emailDmarcSenderSchema).nullable(),
});

const emailDomainSchema = z.object({
	id: z.string(),
	domain: z.string(),
	kind: z.nativeEnum(EmailDomainKind),
	status: z.nativeEnum(EmailDomainStatus),
	createdAt: z.date(),
	verifiedAt: z.date().nullable(),
	lastCheckedAt: z.date().nullable(),
	lastError: z.string().nullable(),
	/** Ploy writes this domain's records itself (Ploy DNS or ploy.email). */
	managedDns: z.boolean(),
	/** Mail to this domain is accepted and routed to workers. */
	receivingEnabled: z.boolean(),
	receiveOnly: z.boolean().openapi({
		description:
			"The domain was added as receive-only: nothing can be sent from it, whatever a project's email settings allow. Cannot be changed.",
	}),
	/** When the per-record DNS checks ran; null when none are stored. */
	recordsCheckedAt: z.date().nullable(),
	records: z.array(dnsRecordSchema),
	dmarc: emailDomainDmarcSchema.nullable().openapi({
		description:
			"DMARC policy of a custom domain and the other mail senders it is based on; null for the ploy.email domain.",
	}),
});

const emailRouteSchema = z.object({
	id: z.string(),
	pattern: z.string(),
	projectId: z.string(),
	projectName: z.string(),
	/** The project's receive-only `email.inbox` address. */
	inbox: z.boolean(),
	createdAt: z.date(),
});

const emailInboundSchema = z.object({
	id: z.string(),
	createdAt: z.date(),
	projectId: z.string().nullable(),
	projectName: z.string().nullable(),
	recipient: z.string(),
	from: z.string(),
	subject: z.string(),
	status: z.nativeEnum(EmailInboundStatus),
	attempts: z.number(),
	/** When delivery is attempted next, e.g. after a sending limit resets. */
	nextAttemptAt: z.date().nullable(),
	rejectReason: z.string().nullable(),
	error: z.string().nullable(),
	deliveredAt: z.date().nullable(),
	/** Delivery failed and the stored copy can still be delivered again. */
	retryable: z.boolean(),
	manualRetriesRemaining: z.number(),
});

type EmailInboundRow = typeof tables.emailInbound.$inferSelect;

function serializeInbound(
	message: EmailInboundRow,
	projectName: string | null,
): z.infer<typeof emailInboundSchema> {
	return {
		id: message.id,
		createdAt: message.createdAt,
		projectId: message.projectId,
		projectName,
		recipient: message.recipient,
		from: message.fromAddress ?? message.envelopeFrom,
		subject: message.subject,
		status: message.status,
		attempts: message.attempts,
		nextAttemptAt: message.nextAttemptAt,
		rejectReason: message.rejectReason,
		error: message.error,
		deliveredAt: message.deliveredAt,
		...inboundRetryState(message),
	};
}

const emailOutboundSchema = z.object({
	id: z.string(),
	createdAt: z.date(),
	updatedAt: z.date(),
	projectId: z.string().nullable(),
	projectName: z.string().nullable(),
	purpose: z.nativeEnum(EmailPurpose),
	from: z.string(),
	to: z.string(),
	subject: z.string(),
	status: z.nativeEnum(EmailMessageStatus),
	error: z.string().nullable(),
});

const projectFilterQuerySchema = z.object({
	projectId: z.string().min(1).optional(),
});

function projectFilter(projectId: string | undefined) {
	return projectId ? { projectId: { eq: projectId } } : {};
}

const blockLiftSchema = z
	.object({
		status: z.enum(["available", "waiting", "support"]),
		availableAt: z.date().nullable(),
	})
	.openapi({
		description:
			"Whether an owner or admin of the organization can lift the block: available now, waiting until availableAt after repeated bounces, or only through Ploy support.",
	});

const suppressionLiftSchema = z.object({
	id: z.string(),
	email: z.string(),
	projectId: z.string().nullable(),
	projectName: z.string().nullable(),
	reason: z.nativeEnum(EmailSuppressionReason),
	detail: z.string().nullable(),
	blockedAt: z.date(),
	liftedAt: z.date(),
	/** Null for Ploy's admins and for deleted users. */
	liftedBy: z.string().nullable(),
	/** Lifted by a Ploy admin. */
	admin: z.boolean(),
	/** Lifted with an API token instead of in the dashboard. */
	viaToken: z.boolean(),
});

function serializeLift(
	lift: SuppressionLift,
): z.infer<typeof suppressionLiftSchema> {
	return {
		id: lift.id,
		email: lift.email,
		projectId: lift.projectId,
		projectName: lift.projectName,
		reason: lift.reason,
		detail: lift.detail,
		blockedAt: lift.blockedAt,
		liftedAt: lift.createdAt,
		liftedBy: lift.admin ? null : lift.userEmail,
		admin: lift.admin,
		viaToken: lift.viaToken,
	};
}

/** Whether the request's session came as a bearer token, as the CLI sends it. */
export function usesApiToken(c: Context<ServerTypes>): boolean {
	const token = c.get("session")?.token;
	return (
		token !== undefined && c.req.header("authorization") === `Bearer ${token}`
	);
}

const emailAccessSchema = z.object({
	status: z.nativeEnum(EmailAccessStatus),
	useCase: z.string(),
	reviewNote: z.string().nullable(),
	projectDailyLimit: z.number(),
	organizationDailyLimit: z.number(),
	createdAt: z.date(),
	reviewedAt: z.date().nullable(),
});

export async function assertMember(userId: string, organizationId: string) {
	const membership = await db.query.userOrganization.findFirst({
		where: {
			userId: { eq: userId },
			organizationId: { eq: organizationId },
		},
		with: { organization: { columns: { status: true } } },
	});
	if (
		!membership?.organization ||
		membership.organization.status === OrganizationStatus.DELETED
	) {
		throw new HTTPException(404, { message: "Organization not found" });
	}
}

export function requireUser(user: ServerTypes["Variables"]["user"]) {
	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}
	return user;
}

async function serializeDomain(
	row: EmailDomainRow,
): Promise<z.infer<typeof emailDomainSchema>> {
	const zone =
		row.kind === EmailDomainKind.CUSTOM
			? await findManagedDnsDomain(row.organizationId, row.domain)
			: null;
	const managedDns = row.kind === EmailDomainKind.PLATFORM || zone !== null;
	const records = emailDomainDnsRecords(row);
	const { checkedAt, checks } = storedRecordChecks(row, records);
	return {
		id: row.id,
		domain: row.domain,
		kind: row.kind,
		status: emailDomainVerification(row),
		createdAt: row.createdAt,
		verifiedAt: row.verifiedAt,
		lastCheckedAt: row.lastCheckedAt,
		lastError: row.lastError,
		managedDns,
		receivingEnabled: isReceivingDomain(row),
		receiveOnly: row.receiveOnlyStatus !== null,
		recordsCheckedAt: checkedAt,
		records: records.map((record, index) => ({
			...record,
			check: checks[index],
		})),
		dmarc: await emailDomainDmarc(row, zone),
	};
}

export async function findDomain(organizationId: string, domainId: string) {
	const row = await db.query.emailDomain.findFirst({
		where: { id: { eq: domainId }, organizationId: { eq: organizationId } },
	});
	if (!row) {
		throw new HTTPException(404, { message: "Email domain not found" });
	}
	return row;
}

const getEmailRoute = createRoute({
	method: "get",
	path: "/{orgId}/email",
	request: { params: z.object({ orgId: z.string() }) },
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						access: emailAccessSchema.nullable(),
						domains: z.array(emailDomainSchema),
					}),
				},
			},
			description: "Email access and sending domains of the organization.",
		},
	},
});

email.openapi(getEmailRoute, async (c) => {
	const user = requireUser(c.get("user"));
	const { orgId } = c.req.valid("param");
	await assertMember(user.id, orgId);

	const [access, rows] = await Promise.all([
		db.query.emailAccess.findFirst({
			where: { organizationId: { eq: orgId } },
		}),
		db.query.emailDomain.findMany({
			where: { organizationId: { eq: orgId } },
			orderBy: { createdAt: "asc" },
		}),
	]);

	return c.json(
		{
			access: access
				? {
						status: access.status,
						useCase: access.useCase,
						reviewNote: access.reviewNote,
						projectDailyLimit: access.projectDailyLimit,
						organizationDailyLimit: access.organizationDailyLimit,
						createdAt: access.createdAt,
						reviewedAt: access.reviewedAt,
					}
				: null,
			domains: await Promise.all(rows.map((row) => serializeDomain(row))),
		},
		200,
	);
});

const deliverabilityRoute = createRoute({
	method: "get",
	path: "/{orgId}/email/deliverability",
	request: {
		params: z.object({ orgId: z.string() }),
		query: projectFilterQuerySchema.extend({
			blockedOffset: z.coerce.number().int().min(0).default(0),
			blockedLimit: z.coerce.number().int().min(1).max(100).default(10),
		}),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						reputation: z.object({
							since: z.date(),
							windowDays: z.number(),
							sent: z.number(),
							bounced: z.number(),
							complained: z.number(),
							bounceRate: z.number().nullable(),
							complaintRate: z.number().nullable(),
							maxBounceRate: z.number(),
							maxComplaintRate: z.number(),
							minSendsForBounceRate: z.number(),
						}),
						blocked: z.object({
							total: z.number(),
							addresses: z.array(
								z.object({
									email: z.string(),
									reason: z.nativeEnum(EmailSuppressionReason),
									detail: z.string().nullable(),
									createdAt: z.date(),
									lift: blockLiftSchema,
								}),
							),
						}),
					}),
				},
			},
			description:
				"Bounce and spam-complaint rates sending is paused on, and the addresses Ploy no longer sends the organization's email to. With projectId, only the addresses that project's email got blocked; the rates always cover the organization.",
		},
	},
});

email.openapi(deliverabilityRoute, async (c) => {
	const user = requireUser(c.get("user"));
	const { orgId } = c.req.valid("param");
	const { blockedOffset, blockedLimit, projectId } = c.req.valid("query");
	await assertMember(user.id, orgId);

	const [reputation, blocked] = await Promise.all([
		getEmailReputation(orgId),
		listBlockedAddresses(orgId, {
			limit: blockedLimit,
			offset: blockedOffset,
			projectId,
		}),
	]);
	return c.json(
		{
			reputation,
			blocked: {
				total: blocked.total,
				addresses: blocked.addresses.map((address) => ({
					email: address.email,
					reason: address.reason,
					detail: address.detail,
					createdAt: address.createdAt,
					lift: address.lift,
				})),
			},
		},
		200,
	);
});

const liftBlockRoute = createRoute({
	method: "post",
	path: "/{orgId}/email/blocked/lift",
	request: {
		params: z.object({ orgId: z.string() }),
		body: {
			content: {
				"application/json": {
					// In the body, so that no access log contains the address.
					schema: z.object({ email: z.string().trim().min(1).max(320) }),
				},
			},
		},
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({ lift: suppressionLiftSchema }),
				},
			},
			description:
				"Lifts the block of an address the organization's own email bounced on, for every sender. Organization owners and admins only. Refusals carry a code: not_blocked, lift_not_allowed (complaints, manual blocks and repeated bounces need Ploy support), lift_not_yet and lift_limit_reached (both with availableAt), or lift_failed (nothing was lifted; try again).",
		},
	},
});

email.openapi(liftBlockRoute, async (c) => {
	const user = requireUser(c.get("user"));
	const { orgId } = c.req.valid("param");
	await assertOrganizationManager(user.id, orgId);

	const lift = await liftOwnBlock(orgId, c.req.valid("json").email, {
		userId: user.id,
		viaToken: usesApiToken(c),
	});
	return c.json({ lift: serializeLift(lift) }, 200);
});

const listLiftsRoute = createRoute({
	method: "get",
	path: "/{orgId}/email/blocked/lifts",
	request: {
		params: z.object({ orgId: z.string() }),
		query: projectFilterQuerySchema.extend({
			offset: z.coerce.number().int().min(0).default(0),
			limit: z.coerce.number().int().min(1).max(100).default(10),
		}),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						total: z.number(),
						lifts: z.array(suppressionLiftSchema),
					}),
				},
			},
			description:
				"Blocks lifted for the organization, newest first, optionally of one project. Organization owners and admins only.",
		},
	},
});

email.openapi(listLiftsRoute, async (c) => {
	const user = requireUser(c.get("user"));
	const { orgId } = c.req.valid("param");
	const { projectId, offset, limit } = c.req.valid("query");
	await assertOrganizationManager(user.id, orgId);

	const { total, lifts } = await listSuppressionLifts(orgId, {
		projectId,
		offset,
		limit,
	});
	return c.json({ total, lifts: lifts.map(serializeLift) }, 200);
});

const statsRoute = createRoute({
	method: "get",
	path: "/{orgId}/email/stats",
	request: {
		params: z.object({ orgId: z.string() }),
		query: projectFilterQuerySchema.extend({
			days: z.enum(["7", "30"]).default("7"),
		}),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						days: z.number(),
						since: z.date(),
						sent: z.number(),
						delivered: z.number(),
						bounced: z.number(),
						complained: z.number(),
						failed: z.number(),
						received: z.number(),
					}),
				},
			},
			description:
				"Emails sent (one per recipient) by delivery status and emails received over the last 7 or 30 days, optionally of one project.",
		},
	},
});

email.openapi(statsRoute, async (c) => {
	const user = requireUser(c.get("user"));
	const { orgId } = c.req.valid("param");
	const { projectId, days } = c.req.valid("query");
	await assertMember(user.id, orgId);

	const windowDays = Number(days);
	const since = new Date(Date.now() - windowDays * 24 * 60 * 60 * 1000);
	const message = tables.emailMessage;
	const inbound = tables.emailInbound;
	const withStatus = (...statuses: EmailMessageStatus[]) =>
		sql<number>`count(*) filter (where ${inArray(message.status, statuses)})::int`;
	const [[outbound], [received]] = await Promise.all([
		db
			.select({
				sent: sql<number>`count(*)::int`,
				delivered: withStatus(EmailMessageStatus.DELIVERED),
				bounced: withStatus(EmailMessageStatus.BOUNCED),
				complained: withStatus(EmailMessageStatus.COMPLAINED),
				failed: withStatus(
					EmailMessageStatus.REJECTED,
					EmailMessageStatus.FAILED,
				),
			})
			.from(message)
			.where(
				and(
					eq(message.organizationId, orgId),
					gte(message.createdAt, since),
					projectId ? eq(message.projectId, projectId) : undefined,
				),
			),
		db
			.select({ count: sql<number>`count(*)::int` })
			.from(inbound)
			.where(
				and(
					eq(inbound.organizationId, orgId),
					gte(inbound.createdAt, since),
					projectId ? eq(inbound.projectId, projectId) : undefined,
				),
			),
	]);
	return c.json(
		{
			days: windowDays,
			since,
			sent: outbound?.sent ?? 0,
			delivered: outbound?.delivered ?? 0,
			bounced: outbound?.bounced ?? 0,
			complained: outbound?.complained ?? 0,
			failed: outbound?.failed ?? 0,
			received: received?.count ?? 0,
		},
		200,
	);
});

const requestAccessRoute = createRoute({
	method: "post",
	path: "/{orgId}/email/access",
	request: {
		params: z.object({ orgId: z.string() }),
		body: {
			content: {
				"application/json": {
					schema: z.object({
						useCase: z.string().trim().min(20).max(2000),
					}),
				},
			},
		},
	},
	responses: {
		200: {
			content: {
				"application/json": { schema: z.object({ access: emailAccessSchema }) },
			},
			description: "Email access requested.",
		},
	},
});

email.openapi(requestAccessRoute, async (c) => {
	const user = requireUser(c.get("user"));
	const { orgId } = c.req.valid("param");
	const { useCase } = c.req.valid("json");

	const existing = await db.query.emailAccess.findFirst({
		where: { organizationId: { eq: orgId } },
	});
	if (
		existing &&
		existing.status !== EmailAccessStatus.REJECTED &&
		existing.status !== EmailAccessStatus.REQUESTED
	) {
		throw new HTTPException(409, {
			message:
				existing.status === EmailAccessStatus.APPROVED
					? "Email is already enabled for this organization."
					: "Email sending is paused for this organization. Contact support to resume it.",
		});
	}

	const values = {
		organizationId: orgId,
		status: EmailAccessStatus.REQUESTED,
		useCase,
		requestedByUserId: user.id,
		reviewNote: null,
		reviewedAt: null,
		reviewedByUserId: null,
	};
	const [access] = await db
		.insert(tables.emailAccess)
		.values(values)
		.onConflictDoUpdate({
			target: tables.emailAccess.organizationId,
			set: values,
		})
		.returning();

	return c.json(
		{
			access: {
				status: access.status,
				useCase: access.useCase,
				reviewNote: access.reviewNote,
				projectDailyLimit: access.projectDailyLimit,
				organizationDailyLimit: access.organizationDailyLimit,
				createdAt: access.createdAt,
				reviewedAt: access.reviewedAt,
			},
		},
		200,
	);
});

const addDomainBodySchema = z.object({
	domain: z.string().trim().min(3).max(253),
	dmarcPolicy: dmarcPolicySettingSchema.optional(),
});

const addDomainRoute = createRoute({
	method: "post",
	path: "/{orgId}/email/domains",
	request: {
		params: z.object({ orgId: z.string() }),
		body: {
			content: {
				"application/json": {
					schema: addDomainBodySchema,
				},
			},
		},
	},
	responses: {
		201: {
			content: {
				"application/json": { schema: z.object({ domain: emailDomainSchema }) },
			},
			description: "Custom sending domain added.",
		},
	},
});

async function addDomain(
	orgId: string,
	body: z.infer<typeof addDomainBodySchema>,
	receiveOnly: boolean,
): Promise<z.infer<typeof emailDomainSchema>> {
	const domain = normalizeDomain(body.domain);
	if (!domain) {
		throw new EmailError("invalid_domain", "Enter a domain like example.com.");
	}

	const access = await db.query.emailAccess.findFirst({
		where: { organizationId: { eq: orgId } },
		columns: { status: true },
	});
	if (access?.status !== EmailAccessStatus.APPROVED) {
		throw new EmailError(
			"access_not_approved",
			"Email must be enabled for this organization before adding domains.",
		);
	}

	const { row } = await addCustomDomain(
		orgId,
		domain,
		body.dmarcPolicy,
		receiveOnly,
	);
	return await serializeDomain(row);
}

email.openapi(addDomainRoute, async (c) => {
	const { orgId } = c.req.valid("param");
	const domain = await addDomain(orgId, c.req.valid("json"), false);
	return c.json({ domain }, 201);
});

// A route of its own, not a field of the one above: an API version without it
// answers 404 instead of ignoring the field and adding a domain that can send.
const addReceiveOnlyDomainRoute = createRoute({
	method: "post",
	path: "/{orgId}/email/receive-only-domains",
	request: {
		params: z.object({ orgId: z.string() }),
		body: {
			content: { "application/json": { schema: addDomainBodySchema } },
		},
	},
	responses: {
		201: {
			content: {
				"application/json": { schema: z.object({ domain: emailDomainSchema }) },
			},
			description:
				"Custom domain added that can receive email but never send it. Receiving is turned on separately.",
		},
	},
});

email.openapi(addReceiveOnlyDomainRoute, async (c) => {
	const { orgId } = c.req.valid("param");
	const domain = await addDomain(orgId, c.req.valid("json"), true);
	return c.json({ domain }, 201);
});

const verifyDomainRoute = createRoute({
	method: "post",
	path: "/{orgId}/email/domains/{domainId}/verify",
	request: {
		params: z.object({ orgId: z.string(), domainId: z.string() }),
	},
	responses: {
		200: {
			content: {
				"application/json": { schema: z.object({ domain: emailDomainSchema }) },
			},
			description: "Verification refreshed, with a check of each DNS record.",
		},
	},
});

email.openapi(verifyDomainRoute, async (c) => {
	const { orgId, domainId } = c.req.valid("param");
	const row = await refreshEmailDomain(await findDomain(orgId, domainId));
	return c.json({ domain: await serializeDomain(row) }, 200);
});

const deleteDomainRoute = createRoute({
	method: "delete",
	path: "/{orgId}/email/domains/{domainId}",
	request: {
		params: z.object({ orgId: z.string(), domainId: z.string() }),
	},
	responses: {
		200: {
			content: {
				"application/json": { schema: z.object({ success: z.boolean() }) },
			},
			description: "Custom sending domain removed.",
		},
	},
});

email.openapi(deleteDomainRoute, async (c) => {
	const { orgId, domainId } = c.req.valid("param");
	const row = await findDomain(orgId, domainId);
	if (row.kind !== EmailDomainKind.CUSTOM) {
		throw new HTTPException(400, {
			message: "The organization's ploy.email domain cannot be removed.",
		});
	}
	await removeEmailDomain(row);
	return c.json({ success: true }, 200);
});

const updateDomainRoute = createRoute({
	method: "patch",
	path: "/{orgId}/email/domains/{domainId}",
	request: {
		params: z.object({ orgId: z.string(), domainId: z.string() }),
		body: {
			content: {
				"application/json": {
					schema: z.object({
						receivingEnabled: z.boolean().optional(),
						dmarcPolicy: dmarcPolicySettingSchema.optional(),
					}),
				},
			},
		},
	},
	responses: {
		200: {
			content: {
				"application/json": { schema: z.object({ domain: emailDomainSchema }) },
			},
			description: "Receiving or the DMARC policy of a custom domain changed.",
		},
	},
});

email.openapi(updateDomainRoute, async (c) => {
	const { orgId, domainId } = c.req.valid("param");
	const { receivingEnabled, dmarcPolicy } = c.req.valid("json");
	let row = await findDomain(orgId, domainId);
	if (row.kind !== EmailDomainKind.CUSTOM) {
		throw new HTTPException(400, {
			message:
				"The organization's ploy.email domain always receives email and its DMARC record is managed by Ploy.",
		});
	}
	if (receivingEnabled !== undefined) {
		row = await setEmailDomainReceiving(row, receivingEnabled);
	}
	if (dmarcPolicy !== undefined) {
		row = await setEmailDomainDmarcPolicy(row, dmarcPolicy);
	}
	return c.json({ domain: await serializeDomain(row) }, 200);
});

const restoreDmarcRoute = createRoute({
	method: "post",
	path: "/{orgId}/email/domains/{domainId}/dmarc/restore",
	request: {
		params: z.object({ orgId: z.string(), domainId: z.string() }),
	},
	responses: {
		200: {
			content: {
				"application/json": { schema: z.object({ domain: emailDomainSchema }) },
			},
			description:
				"The customer's own `_dmarc` record was removed from Ploy DNS and Ploy writes the domain's DMARC record from its setting again.",
		},
	},
});

email.openapi(restoreDmarcRoute, async (c) => {
	const { orgId, domainId } = c.req.valid("param");
	const row = await restorePloyDmarc(await findDomain(orgId, domainId));
	return c.json({ domain: await serializeDomain(row) }, 200);
});

const listRoutesRoute = createRoute({
	method: "get",
	path: "/{orgId}/email/routes",
	request: {
		params: z.object({ orgId: z.string() }),
		query: projectFilterQuerySchema,
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({ routes: z.array(emailRouteSchema) }),
				},
			},
			description:
				"Addresses that deliver received email to a project, from each project's ploy.yaml.",
		},
	},
});

email.openapi(listRoutesRoute, async (c) => {
	const user = requireUser(c.get("user"));
	const { orgId } = c.req.valid("param");
	const { projectId } = c.req.valid("query");
	await assertMember(user.id, orgId);

	const [routes, inboxes] = await Promise.all([
		db.query.emailRoute.findMany({
			where: { organizationId: { eq: orgId }, ...projectFilter(projectId) },
			orderBy: { pattern: "asc" },
			with: { project: { columns: { name: true } } },
		}),
		db.query.projectEmailBinding.findMany({
			where: {
				inboxAddress: { isNotNull: true },
				...projectFilter(projectId),
				project: { organizationId: { eq: orgId } },
			},
			orderBy: { inboxAddress: "asc" },
			columns: {
				id: true,
				projectId: true,
				inboxAddress: true,
				createdAt: true,
			},
			with: { project: { columns: { name: true } } },
		}),
	]);
	return c.json(
		{
			routes: [
				...routes.map((route) => ({
					id: route.id,
					pattern: route.pattern,
					projectId: route.projectId,
					projectName: route.project?.name ?? "",
					inbox: false,
					createdAt: route.createdAt,
				})),
				...inboxes.map((binding) => ({
					id: binding.id,
					pattern: binding.inboxAddress ?? "",
					projectId: binding.projectId,
					projectName: binding.project?.name ?? "",
					inbox: true,
					createdAt: binding.createdAt,
				})),
			],
		},
		200,
	);
});

const listInboundRoute = createRoute({
	method: "get",
	path: "/{orgId}/email/inbound",
	request: {
		params: z.object({ orgId: z.string() }),
		query: projectFilterQuerySchema,
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({ messages: z.array(emailInboundSchema) }),
				},
			},
			description:
				"The organization's latest 100 received emails, optionally of one project.",
		},
	},
});

email.openapi(listInboundRoute, async (c) => {
	const user = requireUser(c.get("user"));
	const { orgId } = c.req.valid("param");
	const { projectId } = c.req.valid("query");
	await assertMember(user.id, orgId);

	const messages = await db.query.emailInbound.findMany({
		where: { organizationId: { eq: orgId }, ...projectFilter(projectId) },
		orderBy: { createdAt: "desc" },
		limit: 100,
		with: { project: { columns: { name: true } } },
	});
	return c.json(
		{
			messages: messages.map((message) =>
				serializeInbound(message, message.project?.name ?? null),
			),
		},
		200,
	);
});

const listOutboundRoute = createRoute({
	method: "get",
	path: "/{orgId}/email/outbound",
	request: {
		params: z.object({ orgId: z.string() }),
		query: projectFilterQuerySchema,
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({ messages: z.array(emailOutboundSchema) }),
				},
			},
			description:
				"The organization's latest 100 sent emails, one per recipient, optionally of one project.",
		},
	},
});

email.openapi(listOutboundRoute, async (c) => {
	const user = requireUser(c.get("user"));
	const { orgId } = c.req.valid("param");
	const { projectId } = c.req.valid("query");
	await assertMember(user.id, orgId);

	const messages = await db.query.emailMessage.findMany({
		where: { organizationId: { eq: orgId }, ...projectFilter(projectId) },
		orderBy: { createdAt: "desc" },
		limit: 100,
		with: { project: { columns: { name: true } } },
	});
	return c.json(
		{
			messages: messages.map((message) => ({
				id: message.id,
				createdAt: message.createdAt,
				updatedAt: message.updatedAt,
				projectId: message.projectId,
				projectName: message.project?.name ?? null,
				purpose: message.purpose,
				from: message.fromAddress,
				to: message.toAddress,
				subject: message.subject,
				status: message.status,
				error: message.error,
			})),
		},
		200,
	);
});

const retryInboundRoute = createRoute({
	method: "post",
	path: "/{orgId}/email/inbound/{id}/retry",
	request: { params: z.object({ orgId: z.string(), id: z.string() }) },
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({ message: emailInboundSchema }),
				},
			},
			description:
				"Queues a failed received email for delivery to the project's email() handler again. Organization owners and admins only; at most three times per email, while its stored copy has not expired.",
		},
	},
});

email.openapi(retryInboundRoute, async (c) => {
	const user = requireUser(c.get("user"));
	const { orgId, id } = c.req.valid("param");
	await assertOrganizationManager(user.id, orgId);

	const message = await db.query.emailInbound.findFirst({
		where: { id: { eq: id }, organizationId: { eq: orgId } },
	});
	if (!message) {
		throw new HTTPException(404, { message: "Received email not found" });
	}
	const { retryable, manualRetriesRemaining } = inboundRetryState(message);
	if (!retryable) {
		throw new HTTPException(409, {
			message:
				message.status !== EmailInboundStatus.FAILED
					? "Only an email whose delivery failed can be retried."
					: manualRetriesRemaining === 0
						? `This email has already been retried ${String(EMAIL_INBOUND_MANUAL_RETRIES)} times.`
						: "The stored copy of this email has expired, so it can no longer be delivered.",
		});
	}

	const [queued] = await db
		.update(tables.emailInbound)
		.set({
			status: EmailInboundStatus.RECEIVED,
			attempts: 0,
			limitDeferrals: 0,
			manualRetries: sql`${tables.emailInbound.manualRetries} + 1`,
			nextAttemptAt: new Date(),
			error: null,
			rejectReason: null,
			deliveredAt: null,
		})
		.where(
			and(
				eq(tables.emailInbound.id, message.id),
				eq(tables.emailInbound.status, EmailInboundStatus.FAILED),
				eq(tables.emailInbound.manualRetries, message.manualRetries),
				isNotNull(tables.emailInbound.s3Key),
			),
		)
		.returning();
	if (!queued) {
		throw new HTTPException(409, {
			message: "This email changed while it was being retried.",
		});
	}
	const project = queued.projectId
		? await db.query.project.findFirst({
				where: { id: { eq: queued.projectId } },
				columns: { name: true },
			})
		: undefined;
	return c.json(
		{ message: serializeInbound(queued, project?.name ?? null) },
		200,
	);
});

export default email;
