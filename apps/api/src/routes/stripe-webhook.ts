import { OpenAPIHono } from "@hono/zod-openapi";

import { syncOrganizationSubscription } from "@/lib/billing.js";
import { stripe } from "@/lib/stripe.js";

import { logger } from "@meetploy/logger";

import type { ServerTypes } from "@/vars.js";
import type Stripe from "stripe";

export const stripeWebhook = new OpenAPIHono<ServerTypes>();

function subscriptionIdOf(event: Stripe.Event): string | null {
	switch (event.type) {
		case "checkout.session.completed": {
			const { subscription } = event.data.object;
			if (!subscription) {
				return null;
			}
			return typeof subscription === "string" ? subscription : subscription.id;
		}
		case "customer.subscription.created":
		case "customer.subscription.updated":
		case "customer.subscription.deleted":
		case "customer.subscription.paused":
		case "customer.subscription.resumed":
			return event.data.object.id;
		default:
			return null;
	}
}

stripeWebhook.post("/webhook", async (c) => {
	const secret = process.env.STRIPE_WEBHOOK_SECRET;
	if (!secret) {
		logger.error("STRIPE_WEBHOOK_SECRET is not set; rejecting Stripe webhook");
		return c.json({ message: "Stripe webhooks are not configured" }, 503);
	}

	const signature = c.req.header("stripe-signature");
	if (!signature) {
		return c.json({ message: "Missing Stripe signature" }, 400);
	}

	const body = await c.req.text();
	let event: Stripe.Event;
	try {
		event = stripe.webhooks.constructEvent(body, signature, secret);
	} catch (error) {
		logger.warn("Invalid Stripe webhook signature", {
			error: error instanceof Error ? error.message : String(error),
		});
		return c.json({ message: "Invalid Stripe signature" }, 400);
	}

	const subscriptionId = subscriptionIdOf(event);
	if (subscriptionId) {
		// Events can arrive out of order, so apply the current state instead of
		// the payload's snapshot.
		const subscription = await stripe.subscriptions.retrieve(subscriptionId);
		await syncOrganizationSubscription(subscription);
	}

	return c.json({ received: true });
});
