import { createRoute, OpenAPIHono } from "@hono/zod-openapi";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import { stripe } from "@/lib/stripe.js";
import { requireOrgRoleForMutations } from "@/middleware/organization-role.js";

import { db } from "@meetploy/db";
import { isPaidPlan } from "@meetploy/shared";

import type { ServerTypes } from "@/vars.js";

/** Origins the dashboard is served from; Stripe only ever redirects back there. */
function dashboardOrigins(): string[] {
	return [
		process.env.UI_URL ?? "http://localhost:3002",
		...(process.env.ORIGIN_URLS ?? "").split(","),
	]
		.map((origin) => origin.trim())
		.filter((origin) => !origin.includes("*") && URL.canParse(origin))
		.map((origin) => new URL(origin).origin);
}

const dashboardUrl = z
	.string()
	.url()
	.refine((url) => dashboardOrigins().includes(new URL(url).origin), {
		message: "URL must point at the Ploy dashboard",
	});

export const billing = new OpenAPIHono<ServerTypes>();
billing.use("/:orgId/*", requireOrgRoleForMutations());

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
						successUrl: dashboardUrl,
						cancelUrl: dashboardUrl,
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

	if (isPaidPlan(org.plan)) {
		throw new HTTPException(400, {
			message: "Organization is already on a paid plan",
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
						returnUrl: dashboardUrl,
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

export default billing;
