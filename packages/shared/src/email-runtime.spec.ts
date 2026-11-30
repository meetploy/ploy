import { describe, expect, it, vi } from "vitest";

import { EMAIL_RUNTIME_CODE } from "./email-runtime.js";

interface InboundMessage {
	from: string;
	to: string;
	headers: Headers;
	raw: ReadableStream<Uint8Array>;
	rawSize: number;
	setReject: (reason: string) => void;
	forward: (
		rcptTo: string,
		headers?: Record<string, string>,
		options?: { relayReplies?: boolean; subjectTag?: boolean },
	) => Promise<void>;
	reply: (options: { text: string }) => Promise<{ id: string }>;
}

interface EmailRuntime {
	initializeEmail: (
		service: { fetch: typeof fetch },
		endpoint: string,
	) => { send: (message: unknown) => Promise<{ id: string }> };
	createInboundEmail: (
		request: Request,
		service: { fetch: typeof fetch },
		endpoint: string,
	) => Promise<{
		message: InboundMessage;
		result: () => unknown;
		errorCode: (error: unknown) => string | undefined;
	}>;
}

const runtime = (await import(
	`data:text/javascript,${encodeURIComponent(EMAIL_RUNTIME_CODE)}`
)) as EmailRuntime;

const RAW = [
	'From: "Jane" <jane@example.com>',
	"To: support@acme.ploy.email",
	"Subject: Help",
	" with my order",
	"Message-ID: <abc@example.com>",
	"",
	"Hello there",
].join("\r\n");

function delivery() {
	return new Request("http://worker/_ploy/email/trigger", {
		method: "POST",
		headers: {
			"X-Ploy-Email-Trigger": "true",
			"X-Ploy-Email-Id": "in_1",
			"X-Ploy-Email-From": "bounce@example.com",
			"X-Ploy-Email-To": "support@acme.ploy.email",
		},
		body: RAW,
	});
}

function service(response: Response = Response.json({ id: "msg_1" })) {
	return {
		fetch: vi.fn(async (_url: string | URL | Request, _init?: RequestInit) =>
			response.clone(),
		),
	};
}

describe("createInboundEmail", () => {
	it("exposes the envelope, parsed headers and the raw message", async () => {
		const { message, result } = await runtime.createInboundEmail(
			delivery(),
			service(),
			"http://internal/runtime/p/d/email/",
		);
		expect(message.from).toBe("bounce@example.com");
		expect(message.to).toBe("support@acme.ploy.email");
		expect(message.headers.get("subject")).toBe("Help with my order");
		expect(message.headers.get("message-id")).toBe("<abc@example.com>");
		expect(message.rawSize).toBe(new TextEncoder().encode(RAW).byteLength);
		expect(await new Response(message.raw).text()).toBe(RAW);
		expect(await new Response(message.raw).text()).toBe(RAW);
		expect(result()).toEqual({ success: true });

		message.setReject("Unknown customer");
		expect(result()).toEqual({ success: true, rejected: "Unknown customer" });
	});

	it("replies and forwards through the scoped endpoint", async () => {
		const scoped = service();
		const { message } = await runtime.createInboundEmail(
			delivery(),
			scoped,
			"http://internal/runtime/p/d/email/",
		);

		expect(await message.reply({ text: "Thanks!" })).toEqual({ id: "msg_1" });
		await message.forward("team@acme.com", { "X-Ticket": "42" });

		const [replyCall, forwardCall] = scoped.fetch.mock.calls;
		expect(replyCall[0]).toBe(
			"http://internal/runtime/p/d/email/inbound/in_1/reply",
		);
		expect(JSON.parse(String(replyCall[1]?.body))).toEqual({ text: "Thanks!" });
		expect(forwardCall[0]).toBe(
			"http://internal/runtime/p/d/email/inbound/in_1/forward?to=team%40acme.com",
		);
		expect(
			(forwardCall[1]?.headers as Record<string, string>)["X-Email-Headers"],
		).toBe('{"X-Ticket":"42"}');

		await message.forward("me@example.org", undefined, {
			relayReplies: true,
		});
		expect(scoped.fetch.mock.calls[2]?.[0]).toBe(
			"http://internal/runtime/p/d/email/inbound/in_1/forward?to=me%40example.org&relay=1",
		);
	});

	it("throws refusals as EmailError with the platform's code", async () => {
		const email = runtime.initializeEmail(
			service(
				Response.json(
					{ code: "quota_exceeded", message: "Limit reached" },
					{ status: 429 },
				),
			),
			"http://internal/runtime/p/d/email/",
		);
		await expect(email.send({})).rejects.toMatchObject({
			name: "EmailError",
			code: "quota_exceeded",
			message: "Limit reached",
		});
	});

	it("reports the code behind a failed delivery", async () => {
		const { message, errorCode } = await runtime.createInboundEmail(
			delivery(),
			service(
				Response.json(
					{
						code: "quota_exceeded",
						message:
							"The daily email limit for this organization has been reached.",
					},
					{ status: 429 },
				),
			),
			"http://internal/runtime/p/d/email/",
		);
		expect(errorCode(new Error("boom"))).toBeUndefined();

		const refusal: unknown = await message
			.forward("team@acme.com")
			.catch((error: unknown) => error);
		expect(errorCode(refusal)).toBe("quota_exceeded");
		expect(errorCode(new Error("Forwarding failed"))).toBe("quota_exceeded");
		expect(
			errorCode(
				Object.assign(new Error("Too many"), {
					name: "EmailError",
					code: "recipient_rate_limited",
				}),
			),
		).toBe("recipient_rate_limited");
	});
});
