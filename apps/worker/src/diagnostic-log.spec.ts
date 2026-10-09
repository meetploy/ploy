import { describe, expect, it } from "vitest";

import { parseDiagnosticLog } from "./diagnostic-log.js";

const requestId = "a1000000-0000-4000-8000-000000000001";
const entry = {
	timestamp: "2026-10-09T00:00:00Z",
	insertId: "insert",
	logName: "stdout",
	resource: {
		type: "k8s_container",
		labels: {
			project_id: "fixture",
			namespace_name: "default",
			container_name: "caddy",
		},
	},
	labels: { "k8s-pod/app": "ploy-proxy" },
	jsonPayload: {
		logger: "http.log.access.log0",
		request_id: requestId,
		status: 500,
		response_source: "application",
	},
};
describe("diagnostic source verification", () => {
	it("accepts scoped access records and creates stable event IDs", () => {
		const result = parseDiagnosticLog(entry, "fixture");
		expect(result).toMatchObject({
			requestId,
			kind: "edge_complete",
			status: 500,
		});
		expect(parseDiagnosticLog(entry, "fixture")?.eventId).toBe(result?.eventId);
	});
	it("rejects untrusted project, namespace, and handler console markers", () => {
		expect(parseDiagnosticLog(entry, "another-project")).toBeNull();
		expect(
			parseDiagnosticLog(
				{
					...entry,
					resource: {
						...entry.resource,
						labels: { ...entry.resource.labels, namespace_name: "other" },
					},
				},
				"fixture",
			),
		).toBeNull();
		expect(
			parseDiagnosticLog(
				{
					...entry,
					labels: { "k8s-pod/app": "ploy-handler" },
					jsonPayload: {
						diagnosticCollector: true,
						diagnostic: parseDiagnosticLog(entry, "fixture"),
					},
				},
				"fixture",
			),
		).toBeNull();
	});
	it.each(["http.log.error", "http.log.error.log0", "http.log.error.log1"])(
		"rejects original caller headers in %s",
		(logger) => {
			const result = parseDiagnosticLog(
				{
					...entry,
					jsonPayload: {
						logger,
						status: 502,
						request: {
							headers: {
								"X-Request-Id": [requestId],
								Authorization: ["secret"],
							},
						},
					},
				},
				"fixture",
			);
			expect(result).toBeNull();
		},
	);
	it("uses trusted access evidence to separate delivery failure from upstream 5xx", () => {
		const base = {
			...entry.jsonPayload,
			status: 502,
			response_source: "",
			diagnostic_version: 1,
			upstream_response_expected: true,
			stream_complete: true,
		};
		expect(
			parseDiagnosticLog({ ...entry, jsonPayload: base }, "fixture"),
		).toMatchObject({
			responseSource: "edge",
			code: "connection_failed",
			streamState: "complete",
		});
		expect(
			parseDiagnosticLog(
				{
					...entry,
					jsonPayload: { ...base, upstream_response_received: true },
				},
				"fixture",
			),
		).toMatchObject({ responseSource: "unknown", code: "none" });
	});
	it("correlates stream warnings without retaining raw error/header payloads", () => {
		const result = parseDiagnosticLog(
			{
				...entry,
				jsonPayload: {
					logger: "http.handlers.reverse_proxy",
					msg: "aborting with incomplete response",
					error: "writing: private error",
					request: {
						headers: {
							"X-Request-Id": [requestId],
							Authorization: ["private token"],
						},
					},
				},
			},
			"fixture",
		);
		expect(result).toMatchObject({
			kind: "downstream_disconnect",
			requestId,
			streamState: "incomplete",
		});
		expect(JSON.stringify(result)).not.toContain("private");
	});
});
