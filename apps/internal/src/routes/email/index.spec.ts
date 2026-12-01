import { OpenAPIHono } from "@hono/zod-openapi";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { emailRoutes } from "./index.js";

const {
	findDeployment,
	findRoutes,
	findInbound,
	sendWorkerEmail,
	replyToInboundEmail,
	forwardInboundEmail,
	EmailError,
} = vi.hoisted(() => {
	class EmailError extends Error {
		public constructor(
			public readonly code: string,
			message: string,
			public readonly status: number,
		) {
			super(message);
		}
	}
	return {
		findDeployment: vi.fn(),
		findRoutes: vi.fn(),
		findInbound: vi.fn(),
		sendWorkerEmail: vi.fn(),
		replyToInboundEmail: vi.fn(),
		forwardInboundEmail: vi.fn(),
		EmailError,
	};
});

vi.mock("@meetploy/email", () => ({
	sendWorkerEmail,
	replyToInboundEmail,
	forwardInboundEmail,
	EmailError,
}));

vi.mock("@meetploy/db", async (importOriginal) => {
	const actual = await importOriginal<object>();
	return {
		...actual,
		db: {
			query: {
				deployment: { findFirst: findDeployment },
				emailRoute: { findMany: findRoutes },
				emailInbound: { findFirst: findInbound },
			},
		},
	};
});

const app = new OpenAPIHono();
app.route("/runtime/:projectId/:deploymentId/email", emailRoutes);

function deployment(
	emailBinding: unknown,
	status = { project: "active", organization: "active" },
) {
	return {
		id: "dep_1",
		project: {
			id: "prj_1",
			organizationId: "org_1",
			status: status.project,
			organization: { status: status.organization },
			emailBinding,
		},
	};
}

const binding = {
	bindingName: "EMAIL",
	fromAddress: "Acme <hello@acme.ploy.email>",
	allowedFrom: ["*@acme.ploy.email"],
};

const message = { to: "jane@example.com", subject: "Hi", text: "Hello" };

function post(
	path: string,
	body: BodyInit = JSON.stringify(message),
	headers: Record<string, string> = { "Content-Type": "application/json" },
) {
	return app.request(`http://internal/runtime/prj_1/dep_1/email${path}`, {
		method: "POST",
		headers,
		body,
	});
}

beforeEach(() => {
	vi.clearAllMocks();
	findRoutes.mockResolvedValue([]);
});

describe("worker email route", () => {
	it("sends with the project's sender policy and receive addresses", async () => {
		findDeployment.mockResolvedValue(deployment(binding));
		findRoutes.mockResolvedValue([{ pattern: "support@acme.ploy.email" }]);
		sendWorkerEmail.mockResolvedValue({
			id: "msg_1",
			messageId: "<ses_1@email.amazonses.com>",
		});

		const response = await post("/send");

		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({
			id: "msg_1",
			messageId: "<ses_1@email.amazonses.com>",
		});
		expect(findDeployment).toHaveBeenCalledWith(
			expect.objectContaining({
				where: { id: "dep_1", projectId: "prj_1" },
			}),
		);
		expect(sendWorkerEmail).toHaveBeenCalledWith({
			organizationId: "org_1",
			projectId: "prj_1",
			policy: {
				defaultFrom: "Acme <hello@acme.ploy.email>",
				allowedFrom: ["*@acme.ploy.email"],
				receive: ["support@acme.ploy.email"],
			},
			message,
		});
	});

	it("rejects a deployment of another project", async () => {
		findDeployment.mockResolvedValue(undefined);

		const response = await app.request(
			"http://internal/runtime/prj_2/dep_1/email/send",
			{ method: "POST", body: "{}" },
		);

		expect(response.status).toBe(404);
		expect(sendWorkerEmail).not.toHaveBeenCalled();
	});

	it.each([
		{ project: "inactive", organization: "active" },
		{ project: "active", organization: "deleted" },
	])("rejects an inactive project or organization (%j)", async (status) => {
		findDeployment.mockResolvedValue(deployment(binding, status));

		const response = await post("/send");

		expect(response.status).toBe(403);
		expect(sendWorkerEmail).not.toHaveBeenCalled();
	});

	it("answers email_not_configured without a binding", async () => {
		findDeployment.mockResolvedValue(deployment(null));

		const response = await post("/send");

		expect(response.status).toBe(404);
		expect(await response.json()).toMatchObject({
			code: "email_not_configured",
		});
		expect(sendWorkerEmail).not.toHaveBeenCalled();
	});

	it("maps refusals to their status and code", async () => {
		findDeployment.mockResolvedValue(deployment(binding));
		sendWorkerEmail.mockRejectedValue(
			new EmailError("quota_exceeded", "The daily email limit...", 429),
		);

		const response = await post("/send");

		expect(response.status).toBe(429);
		expect(await response.json()).toEqual({
			code: "quota_exceeded",
			message: "The daily email limit...",
		});
	});
});

describe("inbound reply and forward", () => {
	const inbound = {
		id: "in_1",
		projectId: "prj_1",
		status: "received",
		recipient: "support@acme.ploy.email",
	};

	it("replies to the project's own received email", async () => {
		findDeployment.mockResolvedValue(
			deployment({ ...binding, bindingName: null }),
		);
		findInbound.mockResolvedValue(inbound);
		replyToInboundEmail.mockResolvedValue({ id: "msg_2" });

		const response = await post(
			"/inbound/in_1/reply",
			JSON.stringify({ text: "Thanks" }),
		);

		expect(response.status).toBe(200);
		expect(replyToInboundEmail).toHaveBeenCalledWith(inbound, {
			text: "Thanks",
		});
	});

	it.each([
		["another project's", { ...inbound, projectId: "prj_2" }],
		["an unrouted", { ...inbound, projectId: null }],
		["a dropped", { ...inbound, status: "dropped" }],
		["a missing", undefined],
	])("refuses %s received email", async (_label, row) => {
		findDeployment.mockResolvedValue(deployment(binding));
		findInbound.mockResolvedValue(row);

		const reply = await post("/inbound/in_1/reply", "{}");
		const forward = await post("/inbound/in_1/forward?to=a@b.com", "raw", {
			"Content-Type": "message/rfc822",
		});

		expect(reply.status).toBe(404);
		expect(forward.status).toBe(404);
		expect(replyToInboundEmail).not.toHaveBeenCalled();
		expect(forwardInboundEmail).not.toHaveBeenCalled();
	});

	it("forwards the raw message with the extra headers", async () => {
		findDeployment.mockResolvedValue(deployment(binding));
		findInbound.mockResolvedValue(inbound);
		forwardInboundEmail.mockResolvedValue({ id: "msg_3" });

		const response = await post(
			"/inbound/in_1/forward?to=team%40acme.com",
			"Subject: Hi\r\n\r\nHello",
			{
				"Content-Type": "message/rfc822",
				"X-Email-Headers": '{"X-Ticket":"42"}',
			},
		);

		expect(response.status).toBe(200);
		const [row, input] = forwardInboundEmail.mock.calls[0] as [
			unknown,
			{ rcptTo: string; raw: Uint8Array; headers: unknown },
		];
		expect(row).toEqual(inbound);
		expect(input.rcptTo).toBe("team@acme.com");
		expect(new TextDecoder().decode(input.raw)).toBe(
			"Subject: Hi\r\n\r\nHello",
		);
		expect(input.headers).toEqual({ "X-Ticket": "42" });
		expect(input).toMatchObject({ relayReplies: false, subjectTag: false });
	});

	it("passes relayReplies and subjectTag through", async () => {
		findDeployment.mockResolvedValue(deployment(binding));
		findInbound.mockResolvedValue(inbound);
		forwardInboundEmail.mockResolvedValue({ id: "msg_4" });

		const response = await post(
			"/inbound/in_1/forward?to=me%40example.org&relay=1&tag=1",
			"Subject: Hi\r\n\r\nHello",
			{ "Content-Type": "message/rfc822" },
		);

		expect(response.status).toBe(200);
		expect(forwardInboundEmail.mock.calls[0]?.[1]).toMatchObject({
			rcptTo: "me@example.org",
			relayReplies: true,
			subjectTag: true,
		});
	});
});
