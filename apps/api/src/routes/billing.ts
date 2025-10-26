import { createRoute, OpenAPIHono } from "@hono/zod-openapi";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import { stripe } from "@/lib/stripe.js";

import { db } from "@ploy/db";

import type { ServerTypes } from "@/vars.js";

export const billing = new OpenAPIHono<ServerTypes>();

const STRIPE_PRO_MONTHLY_PRICE_ID = process.env.STRIPE_PRO_MONTHLY_PRICE_ID;

if (!STRIPE_PRO_MONTHLY_PRICE_ID) {
	throw new Error("STRIPE_PRO_MONTHLY_PRICE_ID is not set");
}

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
		401: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
					}),
				},
			},
			description: "Unauthorized",
		},
		403: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
					}),
				},
			},
			description: "Forbidden",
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
		401: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
					}),
				},
			},
			description: "Unauthorized",
		},
		403: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
					}),
				},
			},
			description: "Forbidden",
		},
		404: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
					}),
				},
			},
			description: "No Stripe customer found",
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
