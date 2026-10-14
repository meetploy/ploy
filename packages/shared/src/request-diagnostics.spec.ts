import { describe, expect, it } from "vitest";

import {
	classifyRequest,
	parseDiagnosticEvent,
} from "./request-diagnostics.js";

import type { DiagnosticEvent } from "./request-diagnostics.js";

const requestId = "a1000000-0000-4000-8000-000000000001";
function event(overrides: Partial<DiagnosticEvent> = {}): DiagnosticEvent {
	return {
		version: 1,
		eventId: "event",
		attemptId: "fixture-attempt",
		requestId,
		timestamp: "2026-10-09T00:00:00.000Z",
		kind: "edge_complete",
		service: "edge",
		phase: "edge",
		code: "none",
		responseSource: "application",
		streamState: "unknown",
		status: 500,
		...overrides,
	};
}
describe("request attribution", () => {
	it("does not blame the customer for an application 500", () => {
		expect(classifyRequest([event()])).toMatchObject({
			category: "application_response",
			confidence: "unknown",
		});
	});
	it("does not turn recovery or a successful retry into a failed request", () => {
		expect(
			classifyRequest([
				event({
					kind: "dependency_failure",
					eventId: "db",
					service: "db",
					code: "timeout",
				}),
				event({ status: 200 }),
			]),
		).toMatchObject({ category: "none" });
	});
	it("distinguishes correlation from explicit causality", () => {
		const failure = event({
			kind: "dependency_failure",
			eventId: "db",
			service: "db",
			code: "timeout",
		});
		expect(classifyRequest([failure, event()])).toMatchObject({
			category: "platform_dependency",
			confidence: "suspected",
		});
		expect(
			classifyRequest([
				failure,
				event({
					kind: "platform_failure",
					eventId: "handler",
					causeEventId: "db",
				}),
				event({ responseSource: "platform" }),
			]),
		).toMatchObject({
			category: "platform_dependency",
			confidence: "confirmed",
			evidenceIds: ["handler", "db"],
		});
	});
	it("keeps native exceptions uncertain and missing logs visible", () => {
		expect(
			classifyRequest([event({ responseSource: "platform" })]),
		).toMatchObject({
			category: "unknown",
			missingEvidence: true,
			missingEvidenceReasons: ["platform_failure"],
		});
		expect(
			classifyRequest([
				event({ kind: "application_exception", code: "uncaught_exception" }),
			]),
		).toMatchObject({
			category: "application_exception",
			confidence: "unknown",
			missingEvidence: true,
		});
	});
	it("blames the application when the runtime stops it at its CPU limit", () => {
		expect(
			classifyRequest([
				event({
					kind: "application_exception",
					service: "handler",
					phase: "invoke",
					code: "resource_limit",
					status: 503,
				}),
				event({ eventId: "edge", status: 503 }),
			]),
		).toMatchObject({
			category: "application_input",
			confidence: "confirmed",
			code: "resource_limit",
		});
	});
	it("counts proxy failure independently of handler delivery", () => {
		expect(classifyRequest([event({ kind: "edge_error" })])).toMatchObject({
			category: "transport",
			confidence: "confirmed",
		});
	});
	it("keeps downstream disconnects separate from upstream failures", () => {
		expect(
			classifyRequest([
				event({ status: 200 }),
				event({ kind: "downstream_disconnect", streamState: "incomplete" }),
			]),
		).toMatchObject({
			category: "downstream_disconnect",
			streamState: "incomplete",
		});
		expect(
			classifyRequest([
				event({ status: 200 }),
				event({ kind: "upstream_stream", streamState: "incomplete" }),
			]),
		).toMatchObject({ category: "transport", streamState: "incomplete" });
	});
	it("rejects forged codes and strips payload fields", () => {
		expect(
			parseDiagnosticEvent({ ...event(), code: "PloyServiceUnavailableError" }),
		).toBeNull();
		expect(
			parseDiagnosticEvent({ ...event(), requestId: "client-value" }),
		).toBeNull();
		expect(
			parseDiagnosticEvent({
				...event(),
				body: "secret",
				sql: "private",
				headers: { Authorization: "secret" },
			}),
		).toEqual(event());
	});
	it("is order-independent", () => {
		const events = [
			event(),
			event({ eventId: "db", kind: "dependency_failure", service: "db" }),
		];
		expect(classifyRequest(events)).toEqual(classifyRequest(events.reverse()));
	});
	it("waits for explicit causal evidence instead of guessing a runtime fault", () => {
		const events = [
			event({ responseSource: "platform" }),
			event({
				kind: "platform_failure",
				eventId: "handler",
				causeEventId: "delayed-db",
			}),
		];
		expect(classifyRequest(events)).toMatchObject({
			category: "platform_dependency",
			confidence: "suspected",
			missingEvidenceReasons: ["causal_event"],
		});
		expect(
			classifyRequest([
				...events,
				event({
					kind: "dependency_failure",
					service: "internal",
					dependency: "db",
					eventId: "delayed-db",
					code: "timeout",
				}),
			]),
		).toMatchObject({
			category: "platform_dependency",
			service: "db",
			confidence: "confirmed",
		});
	});
});
