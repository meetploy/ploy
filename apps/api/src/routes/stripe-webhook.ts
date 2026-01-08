import { OpenAPIHono } from "@hono/zod-openapi";
import { HTTPException } from "hono/http-exception";

import { stripe } from "@/lib/stripe.js";

import {
	BillingInvoiceStatus,
	OrganizationPlan,
	db,
	eq,
	tables,
} from "@meetploy/db";
import { logger } from "@meetploy/logger";

import type { ServerTypes } from "@/vars.js";

export const stripeWebhook = new OpenAPIHono<ServerTypes>();

const STRIPE_WEBHOOK_SECRET = process.env.STRIPE_WEBHOOK_SECRET;

stripeWebhook.post("/webhook", async (c) => {
	if (!STRIPE_WEBHOOK_SECRET) {
		throw new HTTPException(500, {
			message: "Stripe webhook secret not configured",
		});
	}

	const signature = c.req.header("stripe-signature");
	if (!signature) {
		throw new HTTPException(400, {
			message: "Missing stripe-signature header",
		});
	}

	const body = await c.req.text();
	let event;

	try {
		event = stripe.webhooks.constructEvent(
			body,
			signature,
			STRIPE_WEBHOOK_SECRET,
		);
	} catch (err) {
		logger.error(
			"Stripe webhook signature verification failed",
			err instanceof Error ? err : new Error(String(err)),
		);
		throw new HTTPException(400, {
			message: "Invalid signature",
		});
	}

	logger.info("Stripe webhook received", { type: event.type });

	switch (event.type) {
		case "checkout.session.completed": {
			const session = event.data.object;
			const organizationId = session.metadata?.organizationId;
			const customerId = session.customer as string;

			if (organizationId && customerId) {
				await db
					.update(tables.organization)
					.set({
						stripeCustomerId: customerId,
						plan: OrganizationPlan.PRO,
					})
					.where(eq(tables.organization.id, organizationId));

				logger.info("Updated organization with Stripe customer ID", {
					organizationId,
					customerId,
				});
			}
			break;
		}
		case "customer.subscription.deleted": {
			const subscription = event.data.object;
			const organizationId = subscription.metadata?.organizationId;

			if (organizationId) {
				await db
					.update(tables.organization)
					.set({ plan: OrganizationPlan.FREE })
					.where(eq(tables.organization.id, organizationId));

				logger.info("Downgraded organization to free plan", { organizationId });
			}
			break;
		}
		case "invoice.paid": {
			const invoice = event.data.object;
			if (invoice.id) {
				const result = await db
					.update(tables.billingInvoice)
					.set({ status: BillingInvoiceStatus.PAID })
					.where(eq(tables.billingInvoice.stripeInvoiceId, invoice.id))
					.returning();

				if (result.length > 0) {
					logger.info("Updated billing invoice status to paid", {
						stripeInvoiceId: invoice.id,
						billingInvoiceId: result[0].id,
					});
				}
			}
			break;
		}
		case "invoice.payment_failed": {
			const invoice = event.data.object;
			if (invoice.id) {
				const result = await db
					.update(tables.billingInvoice)
					.set({
						status: BillingInvoiceStatus.FAILED,
						errorMessage: "Payment failed",
					})
					.where(eq(tables.billingInvoice.stripeInvoiceId, invoice.id))
					.returning();

				if (result.length > 0) {
					logger.info("Updated billing invoice status to failed", {
						stripeInvoiceId: invoice.id,
						billingInvoiceId: result[0].id,
					});
				}
			}
			break;
		}
	}

	return c.json({ received: true });
});
