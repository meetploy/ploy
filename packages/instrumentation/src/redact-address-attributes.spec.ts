import { SpanKind } from "@opentelemetry/api";
import {
	BasicTracerProvider,
	InMemorySpanExporter,
	SimpleSpanProcessor,
} from "@opentelemetry/sdk-trace-base";
import { describe, expect, it } from "vitest";

import { RedactAddressSpanProcessor } from "./redact-address-attributes.js";

function exportedAttributes(attributes: Record<string, string>) {
	const exporter = new InMemorySpanExporter();
	const provider = new BasicTracerProvider({
		spanProcessors: [
			new RedactAddressSpanProcessor(),
			new SimpleSpanProcessor(exporter),
		],
	});
	provider
		.getTracer("test")
		.startSpan("GET", { kind: SpanKind.SERVER, attributes })
		.end();
	return exporter.getFinishedSpans()[0]?.attributes;
}

describe("RedactAddressSpanProcessor", () => {
	it("hides sensitive values in every attribute that holds an address", () => {
		expect(
			exportedAttributes({
				"url.full": "http://internal/auth/verify?token=hunter2&page=1",
				"http.url": "http://internal/auth/verify?token=hunter2&page=1",
				"http.target": "/auth/verify?token=hunter2&page=1",
				"url.query": "token=hunter2&page=1",
				"url.path": "/auth/verify",
			}),
		).toEqual({
			"url.full": "http://internal/auth/verify?token=REDACTED&page=1",
			"http.url": "http://internal/auth/verify?token=REDACTED&page=1",
			"http.target": "/auth/verify?token=REDACTED&page=1",
			"url.query": "token=REDACTED&page=1",
			"url.path": "/auth/verify",
		});
	});

	it("keeps the form of the query", () => {
		expect(exportedAttributes({ "url.query": "?code=hunter2" })).toEqual({
			"url.query": "?code=REDACTED",
		});
		expect(exportedAttributes({ "url.query": "" })).toEqual({
			"url.query": "",
		});
	});
});
