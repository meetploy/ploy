import { describe, expect, test } from "vitest";

import { buildUpstreamHeaders } from "./proxy.js";

describe("buildUpstreamHeaders", () => {
	test("forwards the AI SDK gateway protocol headers", () => {
		// The AI SDK gateway carries the model and protocol version in headers,
		// not in the body — llmgateway rejects the request without them.
		const incoming = new Headers({
			"ai-language-model-id": "anthropic/claude-sonnet-5",
			"ai-language-model-specification-version": "3",
			"ai-language-model-streaming": "true",
			"ai-gateway-protocol-version": "0.0.1",
		});

		const headers = buildUpstreamHeaders(incoming, "gw-key");

		expect(headers.get("ai-language-model-id")).toBe(
			"anthropic/claude-sonnet-5",
		);
		expect(headers.get("ai-language-model-specification-version")).toBe("3");
		expect(headers.get("ai-language-model-streaming")).toBe("true");
		expect(headers.get("ai-gateway-protocol-version")).toBe("0.0.1");
	});

	test("replaces the caller's credentials with the llmgateway key", () => {
		const incoming = new Headers({
			authorization: "Bearer ploy-ai-token",
			"x-api-key": "ploy-ai-token",
		});

		const headers = buildUpstreamHeaders(incoming, "gw-key");

		expect(headers.get("authorization")).toBe("Bearer gw-key");
		expect(headers.has("x-api-key")).toBe(false);
	});

	test("drops hop-by-hop and inbound-connection headers", () => {
		const incoming = new Headers({
			host: "ai",
			"content-length": "12",
			connection: "keep-alive",
			cookie: "session=1",
			"cf-connecting-ip": "203.0.113.1",
			"x-forwarded-for": "203.0.113.1",
			"x-ploy-attempt-id": "private-attempt",
			// Forwarding this would let upstream pick an encoding the HTTP client
			// decodes for us, leaving a stale content-encoding on the streamed
			// response for the worker to decode a second time.
			"accept-encoding": "br",
		});

		const headers = buildUpstreamHeaders(incoming, "gw-key");

		for (const name of [
			"host",
			"content-length",
			"connection",
			"cookie",
			"cf-connecting-ip",
			"x-forwarded-for",
			"x-ploy-attempt-id",
			"accept-encoding",
		]) {
			expect(headers.has(name)).toBe(false);
		}
	});

	test("defaults the content type but keeps an explicit one", () => {
		expect(
			buildUpstreamHeaders(new Headers(), "gw-key").get("content-type"),
		).toBe("application/json");

		expect(
			buildUpstreamHeaders(
				new Headers({ "content-type": "text/event-stream" }),
				"gw-key",
			).get("content-type"),
		).toBe("text/event-stream");
	});
	test("drops headers nominated by Connection while retaining SDK headers", () => {
		const headers = buildUpstreamHeaders(
			new Headers({
				connection: "x-private, X-Trace",
				"x-private": "private",
				"x-trace": "trace",
				"ai-language-model-id": "arbitrary/model",
			}),
			"key",
		);
		expect(headers.has("x-private")).toBe(false);
		expect(headers.has("x-trace")).toBe(false);
		expect(headers.get("ai-language-model-id")).toBe("arbitrary/model");
	});
});
