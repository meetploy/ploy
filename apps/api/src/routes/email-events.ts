import { OpenAPIHono } from "@hono/zod-openapi";

import {
	confirmSnsSubscription,
	handleSesEvent,
	inboundTopicArn,
	parseInboundNotification,
	parseSnsMessage,
	recordInboundEmail,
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

/**
 * Received mail, announced by SES through SNS after the message was stored in
 * S3. Only records it per recipient; the `email-inbound` worker job fetches
 * the message and delivers it, so this answers well within SNS's timeout.
 */
emailEvents.post("/inbound", async (c) => {
	const message = parseSnsMessage(await c.req.text());
	if (!message || !(await verifySnsMessage(message, inboundTopicArn()))) {
		return c.json({ message: "Invalid SNS message" }, 403);
	}

	if (message.Type === "SubscriptionConfirmation") {
		await confirmSnsSubscription(message);
		logger.info("Confirmed inbound email subscription", {
			topicArn: message.TopicArn,
		});
		return c.body(null, 204);
	}

	if (message.Type === "Notification") {
		const notification = parseInboundNotification(JSON.parse(message.Message));
		if (notification) {
			await recordInboundEmail(notification);
		} else {
			logger.warn("Ignored an inbound email notification", {
				messageId: message.MessageId,
			});
		}
	}
	return c.body(null, 204);
});

export default emailEvents;
