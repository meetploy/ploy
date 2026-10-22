import { describe, expect, it } from "vitest";

import {
	ATTRIBUTION_HEADERS,
	dependencyFailureAttribution,
	requestId,
	withRequestAttribution,
	withRequestId,
	trustedResponseAttribution,
} from "./request-attribution.js";

const id = "fa43fd1d-f53c-4d46-ae75-5e092e46c29b";

describe("request attribution", () => {
	it("preserves valid IDs and replaces invalid IDs independently of trace IDs", () => {
		expect(requestId(id)).toBe(id);
		const request = withRequestId(
			new Request("https://example.test", {
				headers: { "X-Request-Id": "forged", "X-Trace-Id": "client-trace" },
			}),
		);
		expect(request.headers.get("X-Request-Id")).not.toBe("forged");
		expect(request.headers.get("X-Trace-Id")).toBe("client-trace");
		expect(requestId(null)).not.toBe(requestId(null));
	});

	it("overwrites application attribution without consuming its stream", async () => {
		let controller!: ReadableStreamDefaultController<Uint8Array>;
		const stream = new ReadableStream<Uint8Array>({
			start(value) {
				controller = value;
			},
		});
		const response = withRequestAttribution(
			new Response(stream, {
				status: 500,
				headers: Object.fromEntries(
					Object.values(ATTRIBUTION_HEADERS).map((name) => [name, "forged"]),
				),
			}),
			id,
			{
				response_source: "application",
				failure_domain: "unknown",
				error_code: "application_response",
				attribution: "unknown",
			},
		);
		expect(response.status).toBe(500);
		expect(response.body).toBe(stream);
		expect(stream.locked).toBe(false);
		expect(response.headers.get("X-Ploy-Response-Source")).toBe("application");
		expect(response.headers.get("X-Ploy-Attribution")).toBe("unknown");
		expect(response.headers.get("X-Request-Id")).toBe(id);
		controller.enqueue(new TextEncoder().encode("original body"));
		controller.close();
		expect(await response.text()).toBe("original body");
	});

	it.each(["UND_ERR_HEADERS_TIMEOUT", "UND_ERR_CONNECT_TIMEOUT", "ETIMEDOUT"])(
		"classifies %s as a dependency timeout",
		(code) => {
			expect(dependencyFailureAttribution(code)).toMatchObject({
				failure_domain: "platform_dependency",
				error_code: "dependency_timeout",
				attribution: "confirmed",
			});
		},
	);

	it("distinguishes rejected input and connections from unknown DB errors", () => {
		expect(dependencyFailureAttribution(undefined, true)).toMatchObject({
			failure_domain: "application_input",
			attribution: "confirmed",
		});
		expect(dependencyFailureAttribution("ECONNRESET")).toMatchObject({
			failure_domain: "platform_dependency",
			attribution: "confirmed",
		});
		expect(dependencyFailureAttribution("SERVER_ERROR")).toMatchObject({
			failure_domain: "unknown",
			attribution: "unknown",
		});
	});
});

it("bounds metadata from a trusted dispatcher and keeps old handlers unknown", () => {
	expect(trustedResponseAttribution(new Response())).toEqual({
		response_source: "unknown",
		failure_domain: "unknown",
		error_code: "unknown",
		attribution: "unknown",
	});
	expect(
		trustedResponseAttribution(
			new Response(null, {
				headers: {
					"X-Ploy-Response-Source": "application",
					"X-Ploy-Error-Code": "arbitrary-value",
					"X-Ploy-Attribution": "unrecognized",
				},
			}),
		),
	).toEqual({
		response_source: "application",
		failure_domain: "unknown",
		error_code: "unknown",
		attribution: "unknown",
	});
});
