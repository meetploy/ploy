import { createRoute, OpenAPIHono } from "@hono/zod-openapi";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import {
	organizationBilling,
	syncOrganizationSubscription,
	TRIAL_PERIOD_DAYS,
} from "@/lib/billing.js";
import { stripe } from "@/lib/stripe.js";
import { requireOrgRoleForMutations } from "@/middleware/organization-role.js";

import { db, OrganizationPlan, OrganizationStatus } from "@meetploy/db";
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

const billingSchema = z
	.object({
		plan: z.nativeEnum(OrganizationPlan),
		active: z.boolean().openapi({
			description:
				"Whether the organization can create projects and resources. Inactive organizations need a subscription first.",
		}),
		subscriptionStatus: z.string().nullable().openapi({
			description:
				"Stripe subscription status, e.g. trialing, active, past_due or canceled. null when the organization never subscribed.",
		}),
		trialEndsAt: z.date().nullable(),
		trialAvailable: z.boolean().openapi({
			description: "Whether checkout can still start the free trial.",
		}),
	})
	.openapi("OrganizationBilling");

async function findMembership(userId: string, orgId: string) {
	const membership = await db.query.userOrganization.findFirst({
		where: {
			userId: { eq: userId },
			organizationId: { eq: orgId },
		},
		with: {
			organization: true,
		},
	});

	if (
		!membership?.organization ||
		membership.organization.status === OrganizationStatus.DELETED
	) {
		throw new HTTPException(403, {
			message: "You do not have access to this organization",
		});
	}

	return { ...membership, organization: membership.organization };
}

function requireUser(user: ServerTypes["Variables"]["user"]) {
	if (!user) {
		throw new HTTPException(401, {
			message: "Unauthorized",
		});
	}
	return user;
}

const getBilling = createRoute({
	method: "get",
	path: "/{orgId}",
	request: {
		params: z.object({
			orgId: z.string(),
		}),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({ billing: billingSchema }),
				},
			},
			description: "The organization's plan and subscription state",
		},
	},
});

billing.openapi(getBilling, async (c) => {
	const user = requireUser(c.get("user"));
	const { orgId } = c.req.valid("param");
	const { organization } = await findMembership(user.id, orgId);

	return c.json({ billing: organizationBilling(organization) });
});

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
						successUrl: dashboardUrl.openapi({
							description:
								"Where Stripe returns after checkout. A session_id query parameter is appended.",
						}),
						cancelUrl: dashboardUrl,
						trial: z
							.boolean()
							.optional()
							.openapi({
								description: `Start the subscription with a ${TRIAL_PERIOD_DAYS}-day free trial. Only available once per organization.`,
							}),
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
	const user = requireUser(c.get("user"));
	const { orgId } = c.req.valid("param");
	const { successUrl, cancelUrl, trial } = c.req.valid("json");
	const { organization: org } = await findMembership(user.id, orgId);

	if (isPaidPlan(org.plan)) {
		throw new HTTPException(400, {
			message: "Organization is already on a paid plan",
		});
	}

	if (trial && !organizationBilling(org).trialAvailable) {
		throw new HTTPException(400, {
			message: "This organization has already used its free trial",
		});
	}

	const returnUrl = new URL(successUrl);
	returnUrl.searchParams.delete("session_id");
	const separator = returnUrl.search ? "&" : "?";

	const session = await stripe.checkout.sessions.create({
		mode: "subscription",
		payment_method_types: ["card"],
		// A card is collected even when nothing is charged until the trial ends.
		payment_method_collection: "always",
		line_items: [
			{
				price: STRIPE_PRO_MONTHLY_PRICE_ID,
				quantity: 1,
			},
		],
		subscription_data: {
			metadata: {
				organizationId: orgId,
			},
			...(trial
				? {
						trial_period_days: TRIAL_PERIOD_DAYS,
						trial_settings: {
							end_behavior: { missing_payment_method: "cancel" },
						},
					}
				: {}),
		},
		// Stripe substitutes the placeholder, so it must not be URL-encoded.
		success_url: `${returnUrl.toString()}${separator}session_id={CHECKOUT_SESSION_ID}`,
		cancel_url: cancelUrl,
		client_reference_id: orgId,
		...(org.stripeCustomerId
			? { customer: org.stripeCustomerId }
			: { customer_email: user.email }),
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

const confirmCheckoutSession = createRoute({
	method: "post",
	path: "/{orgId}/checkout/confirm",
	request: {
		params: z.object({
			orgId: z.string(),
		}),
		body: {
			content: {
				"application/json": {
					schema: z.object({
						sessionId: z.string().min(1),
					}),
				},
			},
		},
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({ billing: billingSchema }),
				},
			},
			description:
				"The completed checkout was applied to the organization. Webhooks apply it too; this makes it visible right after the redirect.",
		},
	},
});

billing.openapi(confirmCheckoutSession, async (c) => {
	const user = requireUser(c.get("user"));
	const { orgId } = c.req.valid("param");
	const { sessionId } = c.req.valid("json");
	await findMembership(user.id, orgId);

	const session = await stripe.checkout.sessions.retrieve(sessionId, {
		expand: ["subscription"],
	});

	if (session.client_reference_id !== orgId) {
		throw new HTTPException(404, {
			message: "Checkout session not found",
		});
	}

	if (
		session.status !== "complete" ||
		!session.subscription ||
		typeof session.subscription === "string"
	) {
		throw new HTTPException(409, {
			message: "Checkout has not been completed",
		});
	}

	await syncOrganizationSubscription(session.subscription);

	const { organization } = await findMembership(user.id, orgId);
	return c.json({ billing: organizationBilling(organization) });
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
	const user = requireUser(c.get("user"));
	const { orgId } = c.req.valid("param");
	const { returnUrl } = c.req.valid("json");
	const { organization: org } = await findMembership(user.id, orgId);

	if (org.plan !== OrganizationPlan.PRO) {
		throw new HTTPException(400, {
			message: "Organization is not on Pro plan",
		});
	}

	let customerId = org.stripeCustomerId;
	if (!customerId) {
		// Subscriptions created before the customer was stored on the organization
		const subscriptions = await stripe.subscriptions.search({
			query: `metadata['organizationId']:'${orgId.replace(/[^\w-]/g, "")}'`,
			limit: 1,
		});
		const customer = subscriptions.data[0]?.customer;
		customerId =
			typeof customer === "string" ? customer : (customer?.id ?? null);
	}

	if (!customerId) {
		throw new HTTPException(404, {
			message: "No Stripe customer found for this organization",
		});
	}

	const session = await stripe.billingPortal.sessions.create({
		customer: customerId,
		return_url: returnUrl,
	});

	return c.json({
		url: session.url,
	});
});

export default billing;
