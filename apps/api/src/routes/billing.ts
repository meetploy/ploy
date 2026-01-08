import { createRoute, OpenAPIHono } from "@hono/zod-openapi";
import { Decimal } from "decimal.js";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import { stripe } from "@/lib/stripe.js";

import { db, DeploymentStatus, LiveLogKind } from "@meetploy/db";

import type { ServerTypes } from "@/vars.js";

// Pricing constants (must match worker/src/config/pricing.ts)
const PRICING = {
	REQUEST_LOG: {
		BASE_PRICE: new Decimal("0.0001"),
		CPU_TIME_RATE: new Decimal("0.00001"),
	},
	LIVE_LOG: {
		BASE_PRICE: new Decimal("0.00005"),
	},
	D1: {
		ROWS_READ_RATE: new Decimal("0.000000001"),
		ROWS_WRITTEN_RATE: new Decimal("0.000001"),
	},
	STORAGE: {
		PRICE_PER_GB: new Decimal("0.05"),
	},
};

const BYTES_PER_GB = 1024 * 1024 * 1024;

export const billing = new OpenAPIHono<ServerTypes>();

const STRIPE_PRO_MONTHLY_PRICE_ID = process.env.STRIPE_PRO_MONTHLY_PRICE_ID;

const createCheckoutSession = createRoute({
	method: "post",
	path: "/{orgId}/checkout",
	request: {
		params: z.object({
			orgId: z.string(),
		}),
		body: {
			content: {
				"application/json": {
					schema: z.object({
						successUrl: z.string().url(),
						cancelUrl: z.string().url(),
					}),
				},
			},
		},
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						url: z.string(),
					}),
				},
			},
			description: "Stripe checkout session created successfully",
		},
	},
});

billing.openapi(createCheckoutSession, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, {
			message: "Unauthorized",
		});
	}

	const { orgId } = c.req.param();
	const { successUrl, cancelUrl } = c.req.valid("json");

	const userOrganization = await db.query.userOrganization.findFirst({
		where: {
			userId: {
				eq: user.id,
			},
			organizationId: {
				eq: orgId,
			},
		},
		with: {
			organization: true,
		},
	});

	if (!userOrganization || !userOrganization.organization) {
		throw new HTTPException(403, {
			message: "You do not have access to this organization",
		});
	}

	const org = userOrganization.organization;

	if (org.plan === "pro") {
		throw new HTTPException(400, {
			message: "Organization is already on Pro plan",
		});
	}

	const session = await stripe.checkout.sessions.create({
		payment_method_types: ["card"],
		line_items: [
			{
				price: STRIPE_PRO_MONTHLY_PRICE_ID,
				quantity: 1,
			},
		],
		mode: "subscription",
		success_url: successUrl,
		cancel_url: cancelUrl,
		client_reference_id: orgId,
		customer_email: user.email,
		metadata: {
			organizationId: orgId,
			userId: user.id,
		},
	});

	if (!session.url) {
		throw new HTTPException(500, {
			message: "Failed to create checkout session",
		});
	}

	return c.json({
		url: session.url,
	});
});

const createPortalSession = createRoute({
	method: "post",
	path: "/{orgId}/portal",
	request: {
		params: z.object({
			orgId: z.string(),
		}),
		body: {
			content: {
				"application/json": {
					schema: z.object({
						returnUrl: z.string().url(),
					}),
				},
			},
		},
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						url: z.string(),
					}),
				},
			},
			description: "Stripe customer portal session created successfully",
		},
	},
});

billing.openapi(createPortalSession, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, {
			message: "Unauthorized",
		});
	}

	const { orgId } = c.req.param();
	const { returnUrl } = c.req.valid("json");

	const userOrganization = await db.query.userOrganization.findFirst({
		where: {
			userId: {
				eq: user.id,
			},
			organizationId: {
				eq: orgId,
			},
		},
		with: {
			organization: true,
		},
	});

	if (!userOrganization || !userOrganization.organization) {
		throw new HTTPException(403, {
			message: "You do not have access to this organization",
		});
	}

	const org = userOrganization.organization;

	if (org.plan !== "pro") {
		throw new HTTPException(400, {
			message: "Organization is not on Pro plan",
		});
	}

	// Find the customer by searching for subscriptions with this organization's metadata
	const subscriptions = await stripe.subscriptions.search({
		query: `metadata['organizationId']:'${orgId}'`,
		limit: 1,
	});

	if (subscriptions.data.length === 0) {
		throw new HTTPException(404, {
			message: "No Stripe customer found for this organization",
		});
	}

	const customerId = subscriptions.data[0].customer as string;

	const session = await stripe.billingPortal.sessions.create({
		customer: customerId,
		return_url: returnUrl,
	});

	return c.json({
		url: session.url,
	});
});

const getUsage = createRoute({
	method: "get",
	path: "/{orgId}/usage",
	request: {
		params: z.object({
			orgId: z.string(),
		}),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						currentPeriod: z.object({
							start: z.string(),
							end: z.string(),
						}),
						storage: z.object({
							bytes: z.number(),
							costUsd: z.string(),
						}),
						requestLogs: z.object({
							count: z.number(),
							costUsd: z.string(),
						}),
						liveLogs: z.object({
							count: z.number(),
							costUsd: z.string(),
						}),
						d1: z.object({
							rowsRead: z.number(),
							rowsWritten: z.number(),
							costUsd: z.string(),
						}),
						totalCostUsd: z.string(),
						billingHistory: z.array(
							z.object({
								id: z.string(),
								period: z.string(),
								totalAmount: z.string(),
								status: z.string(),
								stripeInvoiceId: z.string().nullable(),
							}),
						),
					}),
				},
			},
			description: "Current usage and billing history",
		},
	},
});

billing.openapi(getUsage, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, {
			message: "Unauthorized",
		});
	}

	const { orgId } = c.req.param();

	const userOrganization = await db.query.userOrganization.findFirst({
		where: {
			userId: { eq: user.id },
			organizationId: { eq: orgId },
		},
		with: {
			organization: true,
		},
	});

	if (!userOrganization || !userOrganization.organization) {
		throw new HTTPException(403, {
			message: "You do not have access to this organization",
		});
	}

	// Calculate current billing period (current month)
	const now = new Date();
	const currentPeriodStart = new Date(
		Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1),
	);
	const currentPeriodEnd = new Date(
		Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1),
	);

	// Get all projects for this organization
	const projects = await db.query.project.findMany({
		where: { organizationId: { eq: orgId } },
		columns: { id: true },
	});
	const projectIds = projects.map((p) => p.id);

	// Calculate storage from successful deployments
	let storageBytes = 0;
	if (projectIds.length > 0) {
		const deployments = await db.query.deployment.findMany({
			where: {
				projectId: { in: projectIds },
				status: { eq: DeploymentStatus.SUCCESS },
				uploadDirSize: { isNotNull: true },
			},
			columns: {
				projectId: true,
				branch: true,
				uploadDirSize: true,
				createdAt: true,
			},
			orderBy: { createdAt: "desc" },
		});

		// Keep only the latest deployment per project-branch
		const latestByProjectBranch = new Map<string, number>();
		for (const dep of deployments) {
			const key = `${dep.projectId}:${dep.branch}`;
			if (!latestByProjectBranch.has(key) && dep.uploadDirSize) {
				latestByProjectBranch.set(key, dep.uploadDirSize);
			}
		}
		for (const bytes of latestByProjectBranch.values()) {
			storageBytes += bytes;
		}
	}
	const storageCost = new Decimal(storageBytes)
		.div(BYTES_PER_GB)
		.mul(PRICING.STORAGE.PRICE_PER_GB);

	// Get deployment IDs for log queries
	let deploymentIds: string[] = [];
	if (projectIds.length > 0) {
		const allDeployments = await db.query.deployment.findMany({
			where: { projectId: { in: projectIds } },
			columns: { id: true },
		});
		deploymentIds = allDeployments.map((d) => d.id);
	}

	// Get unprocessed request logs for current period
	let requestLogsCount = 0;
	let requestLogsCost = new Decimal(0);
	if (deploymentIds.length > 0) {
		const requestLogs = await db.query.requestLog.findMany({
			where: {
				deploymentId: { in: deploymentIds },
				processedAt: { isNull: true },
				createdAt: {
					gte: currentPeriodStart,
					lt: currentPeriodEnd,
				},
			},
			columns: { cpuTime: true },
		});
		requestLogsCount = requestLogs.length;
		for (const log of requestLogs) {
			const cpuCost = PRICING.REQUEST_LOG.CPU_TIME_RATE.mul(log.cpuTime ?? 0);
			requestLogsCost = requestLogsCost.plus(
				PRICING.REQUEST_LOG.BASE_PRICE.plus(cpuCost),
			);
		}
	}

	// Get unprocessed live logs for current period (excluding AI)
	let liveLogsCount = 0;
	let liveLogsCost = new Decimal(0);
	if (deploymentIds.length > 0) {
		const liveLogs = await db.query.liveLog.findMany({
			where: {
				deploymentId: { in: deploymentIds },
				processedAt: { isNull: true },
				createdAt: {
					gte: currentPeriodStart,
					lt: currentPeriodEnd,
				},
			},
			columns: { kind: true },
		});
		const standardLogs = liveLogs.filter((l) => l.kind !== LiveLogKind.AI);
		liveLogsCount = standardLogs.length;
		liveLogsCost = PRICING.LIVE_LOG.BASE_PRICE.mul(liveLogsCount);
	}

	// Get unprocessed D1 usage for current period
	const d1Usage = await db.query.d1UsageLog.findMany({
		where: {
			organizationId: { eq: orgId },
			processedAt: { isNull: true },
			createdAt: {
				gte: currentPeriodStart,
				lt: currentPeriodEnd,
			},
		},
		columns: { rowsRead: true, rowsWritten: true, price: true },
	});

	let d1RowsRead = 0;
	let d1RowsWritten = 0;
	let d1Cost = new Decimal(0);
	for (const log of d1Usage) {
		d1RowsRead += log.rowsRead;
		d1RowsWritten += log.rowsWritten;
		if (log.price) {
			d1Cost = d1Cost.plus(new Decimal(log.price));
		} else {
			const readCost = PRICING.D1.ROWS_READ_RATE.mul(log.rowsRead);
			const writeCost = PRICING.D1.ROWS_WRITTEN_RATE.mul(log.rowsWritten);
			d1Cost = d1Cost.plus(readCost.plus(writeCost));
		}
	}

	const totalCost = storageCost
		.plus(requestLogsCost)
		.plus(liveLogsCost)
		.plus(d1Cost);

	// Get billing history
	const billingHistory = await db.query.billingInvoice.findMany({
		where: { organizationId: { eq: orgId } },
		orderBy: { billingPeriodStart: "desc" },
		limit: 12,
	});

	return c.json({
		currentPeriod: {
			start: currentPeriodStart.toISOString(),
			end: currentPeriodEnd.toISOString(),
		},
		storage: {
			bytes: storageBytes,
			costUsd: storageCost.toFixed(4),
		},
		requestLogs: {
			count: requestLogsCount,
			costUsd: requestLogsCost.toFixed(4),
		},
		liveLogs: {
			count: liveLogsCount,
			costUsd: liveLogsCost.toFixed(4),
		},
		d1: {
			rowsRead: d1RowsRead,
			rowsWritten: d1RowsWritten,
			costUsd: d1Cost.toFixed(4),
		},
		totalCostUsd: totalCost.toFixed(4),
		billingHistory: billingHistory.map((inv) => ({
			id: inv.id,
			period: inv.billingPeriodStart.toISOString().slice(0, 7),
			totalAmount: inv.totalAmount,
			status: inv.status,
			stripeInvoiceId: inv.stripeInvoiceId,
		})),
	});
});

export default billing;
