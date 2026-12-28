import { redactAddress } from "@meetploy/shared";

import type { Span, SpanProcessor } from "@opentelemetry/sdk-trace-base";

const ADDRESS_ATTRIBUTES = ["url.full", "http.url", "http.target"];
const QUERY_ATTRIBUTE = "url.query";

/**
 * The HTTP instrumentations record the address of every request, and requests
 * to our services carry parameters of the request a project received (a
 * sign-in callback, a link from an email). Runs before a span is exported.
 */
export class RedactAddressSpanProcessor implements SpanProcessor {
	public onStart(span: Span): void {
		for (const name of ADDRESS_ATTRIBUTES) {
			const value = span.attributes[name];
			if (typeof value === "string") {
				span.setAttribute(name, redactAddress(value));
			}
		}
		const query = span.attributes[QUERY_ATTRIBUTE];
		if (typeof query === "string" && query) {
			const redacted = redactAddress(`?${query.replace(/^\?/, "")}`);
			span.setAttribute(
				QUERY_ATTRIBUTE,
				query.startsWith("?") ? redacted : redacted.slice(1),
			);
		}
	}

	public onEnd(): void {
		// Attributes are only set when a span starts.
	}

	public async shutdown(): Promise<void> {
		await Promise.resolve();
	}

	public async forceFlush(): Promise<void> {
		await Promise.resolve();
	}
}
