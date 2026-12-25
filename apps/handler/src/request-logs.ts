import {
	fullHour,
	REQUEST_LOGS_HEADER,
	type RequestLogsSetting,
} from "@meetploy/shared";

import type { ResolvedDeployment } from "./api.js";

/**
 * "unknown" if the setting could not be read in time. Nothing about the
 * request is recorded then, unless the internal API confirms "full" later.
 */
export type RequestLogsState = RequestLogsSetting | "unknown";

/** The state of a deployment that was just resolved. */
export function resolvedRequestLogs(
	deployment: Pick<ResolvedDeployment, "requestLogs" | "requestLogsOutdated">,
): RequestLogsState {
	if (deployment.requestLogs === "off") {
		return "off";
	}
	// An internal API without the setting belongs to a release in which no
	// project could turn its request logs off.
	return deployment.requestLogsOutdated ? "unknown" : "full";
}

const CORRELATION_HEADERS = [
	"x-request-id",
	"x-trace-id",
	"traceparent",
	"tracestate",
	"x-ploy-attempt-id",
];

/**
 * Headers for a call to one of our own services on behalf of a request. Unless
 * the setting is "full", they carry no id that leads back to the request, and
 * tell the service to keep it out of its own logs, diagnostics and traces.
 */
export function serviceCallerHeaders(
	init: ConstructorParameters<typeof Headers>[0],
	requestLogs: RequestLogsState,
): Headers {
	const headers = new Headers(init);
	headers.delete(REQUEST_LOGS_HEADER);
	if (requestLogs !== "full") {
		for (const name of CORRELATION_HEADERS) {
			headers.delete(name);
		}
		headers.set(REQUEST_LOGS_HEADER, "off");
	}
	return headers;
}

const MAX_HOSTS_PER_PROJECT = 100;
const MAX_PROJECTS = 10_000;
const projectHosts = new Map<string, Set<string>>();

/** Remembers a host a project with request logs "off" is served on. */
export function rememberProjectHost(projectId: string, host: string): void {
	let hosts = projectHosts.get(projectId);
	if (!hosts) {
		if (projectHosts.size >= MAX_PROJECTS) {
			projectHosts.clear();
		}
		hosts = new Set();
		projectHosts.set(projectId, hosts);
	}
	if (hosts.size < MAX_HOSTS_PER_PROJECT) {
		hosts.add(host.toLowerCase());
	}
}

/** Headers in which Ploy hands a worker the ids and the address of a caller. */
const PLATFORM_CALLER_HEADERS = [
	"x-request-id",
	"x-trace-id",
	"traceparent",
	"tracestate",
	"x-real-ip",
];

/**
 * The request a worker of a project with request logs "off" sends to the
 * internet. A worker that passes its incoming headers on would otherwise name
 * its project and its caller to whoever receives the request, which can be
 * another project on Ploy that stores them.
 */
export function anonymousOutboundRequest(
	request: Request,
	projectId: string,
): Request {
	const headers = new Headers(request.headers);
	for (const name of Array.from(headers.keys())) {
		if (name.startsWith("x-ploy-") || PLATFORM_CALLER_HEADERS.includes(name)) {
			headers.delete(name);
		}
	}
	for (const name of ["origin", "referer"]) {
		const url = headers.get(name);
		if (
			url &&
			URL.canParse(url) &&
			projectHosts.get(projectId)?.has(new URL(url).hostname)
		) {
			headers.delete(name);
		}
	}
	return new Request(request, { headers });
}

interface AnonymousLog {
	id: string;
	createdAt: string;
	timestamp: number;
}

/** A log line that leads back to no request: a random id and the full hour. */
export function anonymousLog<T extends AnonymousLog>(log: T): T {
	return {
		...log,
		id: crypto.randomUUID(),
		createdAt: fullHour(new Date(log.createdAt)).toISOString(),
		timestamp: fullHour(log.timestamp).getTime(),
	};
}
