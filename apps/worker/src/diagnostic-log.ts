import { createHash } from "node:crypto";

import { isRequestId, parseDiagnosticEvent } from "@meetploy/shared";

import type { DiagnosticEvent } from "@meetploy/shared";

function record(value: unknown): Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: {};
}
/** Cloud resource labels are supplied by Logging, never by customer JSON. */
export function parseDiagnosticLog(
	value: unknown,
	project: string,
): DiagnosticEvent | null {
	const log = record(value);
	const resource = record(log.resource);
	const labels = record(resource.labels);
	if (
		resource.type !== "k8s_container" ||
		labels.project_id !== project ||
		labels.namespace_name !== "default"
	) {
		return null;
	}
	const payload = record(log.jsonPayload);
	const podLabels = record(log.labels);
	const app = podLabels["k8s-pod/app"];
	const container = labels.container_name;
	const services: Record<string, string> = {
		"ploy-db": "db",
		"ploy-internal": "internal",
		"ploy-broker": "broker",
		"ploy-sandbox": "sandbox",
	};
	if (
		app === "ploy-worker" &&
		container === "ploy-worker" &&
		payload.diagnosticCollector === true
	) {
		const event = parseDiagnosticEvent(payload.diagnostic);
		return event?.service === "handler" &&
			[
				"scope",
				"platform_failure",
				"application_exception",
				"dependency_failure",
			].includes(event.kind)
			? event
			: null;
	}
	if (typeof app === "string" && services[app] && container === app) {
		const event = parseDiagnosticEvent(payload.diagnostic);
		if (
			!event ||
			(event.service !== services[app] &&
				!(app === "ploy-internal" && ["ai", "auth"].includes(event.service))) ||
			event.kind !== "dependency_failure"
		) {
			return null;
		}
		// Service events carry correlation only. Ownership comes from the dispatcher.
		delete event.projectId;
		delete event.deploymentId;
		return event;
	}
	if (app !== "ploy-proxy" || container !== "caddy") {
		return null;
	}
	const logger = typeof payload.logger === "string" ? payload.logger : "";
	const request = record(payload.request);
	const headers = record(request.headers);
	const requestId =
		payload.request_id ??
		(payload.logger === "http.handlers.reverse_proxy" &&
		Array.isArray(headers["X-Request-Id"])
			? headers["X-Request-Id"][0]
			: undefined);
	if (
		!isRequestId(requestId) ||
		typeof log.timestamp !== "string" ||
		typeof log.insertId !== "string"
	) {
		return null;
	}
	const eventId = createHash("sha256")
		.update(
			JSON.stringify([
				log.logName,
				labels.project_id,
				labels.location,
				labels.cluster_name,
				labels.pod_name,
				labels.container_name,
				log.insertId,
			]),
		)
		.digest("hex");
	const access = /^http[.]log[.]access([.]|$)/.test(logger);
	const edgeResponse =
		access &&
		String(payload.diagnostic_version) === "1" &&
		String(payload.upstream_response_received) !== "true" &&
		typeof payload.status === "number" &&
		payload.status > 0;
	const edgeFailure =
		access &&
		String(payload.diagnostic_version) === "1" &&
		String(payload.upstream_response_expected) === "true" &&
		String(payload.upstream_response_received) !== "true" &&
		typeof payload.status === "number" &&
		payload.status >= 500;
	const stream =
		logger === "http.handlers.reverse_proxy" &&
		payload.msg === "aborting with incomplete response";
	if (!access && !stream) {
		return null;
	}
	const downstream =
		stream &&
		typeof payload.error === "string" &&
		payload.error.startsWith("writing:");
	return parseDiagnosticEvent({
		version: 1,
		eventId,
		requestId,
		kind: access
			? "edge_complete"
			: downstream
				? "downstream_disconnect"
				: "upstream_stream",
		service: "edge",
		phase: stream ? "stream" : "edge",
		timestamp: log.timestamp,
		code: edgeFailure
			? "connection_failed"
			: access
				? "none"
				: downstream
					? "downstream_closed"
					: "upstream_stream",
		status: payload.status,
		durationMs:
			typeof payload.duration === "number"
				? payload.duration * 1000
				: undefined,
		responseSource: edgeResponse
			? "edge"
			: typeof payload.response_source === "string" && payload.response_source
				? payload.response_source
				: "unknown",
		attemptId:
			typeof payload.handler_attempt_id === "string" &&
			payload.handler_attempt_id
				? payload.handler_attempt_id
				: undefined,
		streamState:
			stream ||
			(access &&
				String(payload.completion_expected) === "true" &&
				String(payload.stream_complete) !== "true")
				? "incomplete"
				: access && String(payload.stream_complete) === "true"
					? "complete"
					: "unknown",
	});
}
