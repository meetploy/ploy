import { describe, expect, it } from "vitest";

import {
	ATTRIBUTION_HEADERS,
	countedFailure,
	countedFailureOfOutcome,
	dependencyFailureAttribution,
	requestId,
	withRequestAttribution,
	withRequestId,
	trustedResponseAttribution,
	type ResponseAttribution,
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

describe("counted failures", () => {
	it.each<
		[
			string,
			ResponseAttribution["response_source"],
			ResponseAttribution["failure_domain"],
			ResponseAttribution["error_code"],
		]
	>([
		[
			"platform_dependency",
			"platform",
			"platform_dependency",
			"dependency_timeout",
		],
		[
			"application_input",
			"platform",
			"application_input",
			"cpu_limit_exceeded",
		],
		[
			"application_exception",
			"application",
			"unknown",
			"worker_invocation_failed",
		],
		["application_response", "application", "unknown", "application_response"],
		["platform_runtime", "platform", "unknown", "platform_request_failed"],
		["platform_runtime", "platform", "unknown", "unknown"],
		["unknown", "application", "unknown", "unknown"],
		["unknown", "unknown", "unknown", "unknown"],
	])(
		"are %s for %s, %s and %s",
		(category, response_source, failure_domain, error_code) => {
			expect(
				countedFailure({
					response_source,
					failure_domain,
					error_code,
					attribution: "unknown",
				}),
			).toBe(category);
		},
	);

	it.each([
		["exceededCpu", "ok", "application_input"],
		["exceededMemory", "ok", "application_input"],
		["exception", "exception", "application_exception"],
		["internalError", "ok", "platform_runtime"],
		// The client left.
		["canceled", "canceled", undefined],
		["responseStreamDisconnected", "ok", undefined],
		["ok", "canceled", undefined],
		// Only the handler broke off, or nothing is known about the app.
		["ok", "exception", "unknown"],
		[undefined, "exceededCpu", "unknown"],
		["ok", "ok", undefined],
		[undefined, undefined, undefined],
	])(
		"after the status, app %s and handler %s, are %s",
		(app, handler, category) => {
			expect(countedFailureOfOutcome(app, handler)).toBe(category);
		},
	);
});
