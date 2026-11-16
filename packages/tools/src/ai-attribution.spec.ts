import { describe, expect, it } from "vitest";

import {
	AI_ATTRIBUTION_LIMITS,
	appAttribution,
	setAIAttributionHeaders,
} from "./ai-attribution.js";

const ploy = {
	organizationId: "org",
	projectId: "project",
	deploymentId: "deployment",
	requestId: "request",
};

function upstream(incoming: Record<string, string>): Headers {
	const headers = new Headers();
	setAIAttributionHeaders(headers, appAttribution(new Headers(incoming)), ploy);
	return headers;
}

describe("appAttribution", () => {
	it("accepts app metadata keys and trims values", () => {
		expect(
			appAttribution(
				new Headers({
					"X-LLMGateway-UID": " user-1 ",
					"x-llmgateway-ip-hash": "ab12",
					"x-llmgateway-route": "/api/chat",
					"x-llmgateway-request-id": "req-1",
					"x-other": "ignored",
					authorization: "Bearer secret",
				}),
			),
		).toEqual({
			values: {
				"ip-hash": "ab12",
				"request-id": "req-1",
				route: "/api/chat",
				uid: "user-1",
			},
			dropped: 0,
		});
	});

	it("keeps plain source headers as app attribution", () => {
		expect(
			appAttribution(
				new Headers({
					"x-source": "noemi.ai",
					"http-referer": "https://noemi.ai/c/1",
					"x-openrouter-title": "Noemi",
					"user-agent": "Mozilla/5.0",
				}),
			),
		).toEqual({
			values: {
				referer: "https://noemi.ai/c/1",
				source: "noemi.ai",
				title: "Noemi",
			},
			dropped: 0,
		});
	});

	it("prefers explicit x-llmgateway keys over plain source headers", () => {
		expect(
			appAttribution(
				new Headers({
					"x-source": "plain",
					"x-llmgateway-source": "explicit",
					"x-title": "title",
					"x-openrouter-title": "openrouter",
				}),
			).values,
		).toEqual({ source: "explicit", title: "title" });
	});

	it("drops an invalid plain source header", () => {
		expect(
			appAttribution(new Headers({ "x-source": "s".repeat(300) })),
		).toEqual({ values: {}, dropped: 1 });
	});

	it.each([
		"ploy-organization",
		"ploy-project",
		"ploy-request-id",
		"ploy",
		"app-uid",
		"app",
		"thinking-type",
		"key",
		"cache",
		"smart-model",
		"prompt-id",
		"-leading-dash",
		"under_score",
		"dot.key",
		"k".repeat(AI_ATTRIBUTION_LIMITS.maxKeyLength + 1),
	])("drops reserved or malformed key %s", (key) => {
		expect(
			appAttribution(new Headers({ [`x-llmgateway-${key}`]: "value" })),
		).toEqual({ values: {}, dropped: 1 });
	});

	it.each([
		["empty", "   "],
		["tab", "a\tb"],
		["non-ASCII", "J\u00fcrgen"],
		["too long", "v".repeat(AI_ATTRIBUTION_LIMITS.maxValueLength + 1)],
	])("drops %s values", (_name, value) => {
		const headers = new Headers();
		headers.set("x-llmgateway-uid", Buffer.from(value).toString("latin1"));
		expect(appAttribution(headers)).toEqual({ values: {}, dropped: 1 });
	});

	it("rejects CR/LF injection before it reaches the proxy", () => {
		expect(
			() =>
				new Headers({ "x-llmgateway-uid": "a\r\nx-llmgateway-ploy-org: b" }),
		).toThrow();
	});

	it("keeps a value of exactly the maximum length", () => {
		const value = "v".repeat(AI_ATTRIBUTION_LIMITS.maxValueLength);
		expect(
			appAttribution(new Headers({ "x-llmgateway-uid": value })).values.uid,
		).toBe(value);
	});

	it("caps the key count deterministically", () => {
		const incoming = new Headers();
		for (let index = 0; index < 20; index++) {
			incoming.set(`x-llmgateway-k${String(index).padStart(2, "0")}`, "v");
		}
		const result = appAttribution(incoming);
		expect(Object.keys(result.values)).toEqual(
			Array.from(
				{ length: AI_ATTRIBUTION_LIMITS.maxKeys },
				(_, index) => `k${String(index).padStart(2, "0")}`,
			),
		);
		expect(result.dropped).toBe(4);
	});

	it("caps the total size", () => {
		const incoming = new Headers();
		for (const key of ["a", "b", "c", "d", "e", "f", "g", "h", "i"]) {
			incoming.set(`x-llmgateway-${key}`, "v".repeat(250));
		}
		const result = appAttribution(incoming);
		const size = Object.entries(result.values).reduce(
			(sum, [key, value]) => sum + key.length + value.length,
			0,
		);
		expect(size).toBeLessThanOrEqual(AI_ATTRIBUTION_LIMITS.maxTotalLength);
		expect(Object.keys(result.values)).toEqual([
			"a",
			"b",
			"c",
			"d",
			"e",
			"f",
			"g",
			"h",
		]);
		expect(result.dropped).toBe(1);
	});

	it("joins repeated headers into one bounded value", () => {
		const incoming = new Headers();
		incoming.append("x-llmgateway-uid", "a");
		incoming.append("x-llmgateway-uid", "b");
		expect(appAttribution(incoming).values).toEqual({ uid: "a, b" });
	});
});

describe("setAIAttributionHeaders", () => {
	it("namespaces app keys and sets Ploy keys", () => {
		const headers = upstream({
			"x-llmgateway-uid": "user-1",
			"x-llmgateway-kind": "chat",
		});
		expect(Object.fromEntries(headers)).toEqual({
			"x-llmgateway-app-kind": "chat",
			"x-llmgateway-app-uid": "user-1",
			"x-llmgateway-ploy-deployment": "deployment",
			"x-llmgateway-ploy-organization": "org",
			"x-llmgateway-ploy-project": "project",
			"x-llmgateway-ploy-request-id": "request",
			"x-source": "meetploy.com",
			"user-agent": "ploy-ai-proxy",
		});
	});

	it("never lets an app set or override Ploy or control headers", () => {
		const headers = upstream({
			"x-llmgateway-ploy-organization": "victim",
			"x-llmgateway-ploy-tenant": "victim",
			"x-llmgateway-app-ploy-project": "victim",
			"x-llmgateway-thinking-type": "enabled",
			"x-llmgateway-tenant": "spoof",
		});
		expect(headers.get("x-llmgateway-ploy-organization")).toBe("org");
		expect(headers.has("x-llmgateway-ploy-tenant")).toBe(false);
		expect(headers.has("x-llmgateway-thinking-type")).toBe(false);
		expect(headers.has("x-llmgateway-app-ploy-project")).toBe(false);
		expect(headers.has("x-llmgateway-app-thinking-type")).toBe(false);
		expect(headers.get("x-llmgateway-app-tenant")).toBe("spoof");
		for (const [name, value] of headers) {
			if (name.startsWith("x-llmgateway-ploy-")) {
				expect(value).not.toBe("victim");
			}
		}
	});

	it("clears stale Ploy keys that do not apply to this request", () => {
		const headers = new Headers({ "x-llmgateway-ploy-tenant": "stale" });
		setAIAttributionHeaders(headers, { values: {}, dropped: 0 }, ploy);
		expect(headers.has("x-llmgateway-ploy-tenant")).toBe(false);
	});
});
