import { OpenAPIHono } from "@hono/zod-openapi";

import {
	confirmSnsSubscription,
	handleSesEvent,
	parseSnsMessage,
	verifySnsMessage,
} from "@meetploy/email";
import { logger } from "@meetploy/logger";

import type { ServerTypes } from "@/vars.js";
import type { SesEvent } from "@meetploy/email";

/**
 * SES delivery events (bounces, complaints, deliveries), delivered by Amazon
 * SNS. Unauthenticated: every message is checked against SNS's signature and
 * Ploy's events topic before anything is applied.
 */
export const emailEvents = new OpenAPIHono<ServerTypes>();

emailEvents.post("/events", async (c) => {
	const message = parseSnsMessage(await c.req.text());
	if (!message || !(await verifySnsMessage(message))) {
		return c.json({ message: "Invalid SNS message" }, 403);
	}

	if (message.Type === "SubscriptionConfirmation") {
		await confirmSnsSubscription(message);
		logger.info("Confirmed SES events subscription", {
			topicArn: message.TopicArn,
		});
		return c.body(null, 204);
	}

	if (message.Type === "Notification") {
		await handleSesEvent(JSON.parse(message.Message) as SesEvent);
	}
	return c.body(null, 204);
});

export default emailEvents;
