export const DIAGNOSTIC_VERSION = 1;
export const diagnosticKinds = [
	"scope",
	"edge_complete",
	"edge_error",
	"platform_failure",
	"dependency_failure",
	"application_exception",
	"upstream_stream",
	"downstream_disconnect",
] as const;
export const diagnosticServices = [
	"edge",
	"handler",
	"db",
	"internal",
	"broker",
	"auth",
	"ai",
	"sandbox",
	"worker",
] as const;
export const diagnosticPhases = [
	"edge",
	"resolve",
	"assets",
	"load",
	"invoke",
	"managed_request",
	"ingest",
	"stream",
] as const;
export const diagnosticCodes = [
	"none",
	"unavailable",
	"timeout",
	"connection_failed",
	"connection_reset",
	"invalid_input",
	"resource_limit",
	"uncaught_exception",
	"response_5xx",
	"upstream_stream",
	"downstream_closed",
	"internal",
	"unknown",
] as const;
export const responseSources = [
	"edge",
	"platform",
	"application",
	"unknown",
] as const;
export const failureCategories = [
	"none",
	"transport",
	"platform_dependency",
	"platform_runtime",
	"application_input",
	"application_exception",
	"application_response",
	"downstream_disconnect",
	"unknown",
] as const;
export type DiagnosticService = (typeof diagnosticServices)[number];
export interface DiagnosticEvent {
	version: 1;
	eventId: string;
	requestId: string;
	attemptId?: string;
	causeEventId?: string;
	traceId?: string;
	spanId?: string;
	organizationId?: string;
	projectId?: string;
	deploymentId?: string;
	kind: (typeof diagnosticKinds)[number];
	service: DiagnosticService;
	dependency?: DiagnosticService;
	phase: (typeof diagnosticPhases)[number];
	code: (typeof diagnosticCodes)[number];
	timestamp: string;
	durationMs?: number;
	status?: number;
	responseSource: (typeof responseSources)[number];
	streamState: "unknown" | "complete" | "incomplete";
}
export const missingEvidenceReasons = [
	"edge_record",
	"response_status",
	"handler_response",
	"platform_failure",
	"stream_completion",
	"conflicting_evidence",
	"evidence_limit",
	"causal_event",
] as const;
export interface RequestAttribution {
	version: 1;
	responseSource: (typeof responseSources)[number];
	category: (typeof failureCategories)[number];
	confidence: "confirmed" | "suspected" | "unknown";
	service: DiagnosticService | null;
	code: (typeof diagnosticCodes)[number];
	evidenceIds: string[];
	missingEvidence: boolean;
	missingEvidenceReasons?: (typeof missingEvidenceReasons)[number][];
	streamState: DiagnosticEvent["streamState"];
}
export function isRequestId(value: unknown): value is string {
	return (
		typeof value === "string" &&
		/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
			value,
		)
	);
}
function member<T extends string>(
	values: readonly T[],
	value: unknown,
): value is T {
	return typeof value === "string" && values.includes(value as T);
}
function identifier(value: unknown): value is string {
	return typeof value === "string" && /^[A-Za-z0-9_:./-]{1,160}$/.test(value);
}
/** Allowlist serialization also removes accidental payload/credential fields. Producer identity is checked by the collector. */
export function parseDiagnosticEvent(value: unknown): DiagnosticEvent | null {
	if (!value || typeof value !== "object") {
		return null;
	}
	const v = value as Record<string, unknown>;
	if (
		v.version !== 1 ||
		!identifier(v.eventId) ||
		!isRequestId(v.requestId) ||
		!member(diagnosticKinds, v.kind) ||
		!member(diagnosticServices, v.service) ||
		!member(diagnosticPhases, v.phase) ||
		!member(diagnosticCodes, v.code) ||
		!member(responseSources, v.responseSource) ||
		!member(["unknown", "complete", "incomplete"], v.streamState) ||
		typeof v.timestamp !== "string" ||
		!Number.isFinite(Date.parse(v.timestamp))
	) {
		return null;
	}
	if (v.dependency !== undefined && !member(diagnosticServices, v.dependency)) {
		return null;
	}
	const event: DiagnosticEvent = {
		version: 1,
		eventId: v.eventId,
		requestId: v.requestId,
		kind: v.kind,
		service: v.service,
		phase: v.phase,
		code: v.code,
		responseSource: v.responseSource,
		streamState: v.streamState,
		timestamp: new Date(v.timestamp).toISOString(),
	};
	if (member(diagnosticServices, v.dependency)) {
		event.dependency = v.dependency;
	}
	for (const key of [
		"attemptId",
		"causeEventId",
		"traceId",
		"spanId",
		"organizationId",
		"projectId",
		"deploymentId",
	] as const) {
		if (v[key] !== undefined) {
			if (!identifier(v[key])) {
				if (key === "traceId" || key === "spanId") {
					continue;
				}
				return null;
			}
			event[key] = v[key];
		}
	}
	if (v.status !== undefined) {
		if (
			typeof v.status !== "number" ||
			!Number.isInteger(v.status) ||
			v.status < 0 ||
			v.status > 599
		) {
			return null;
		}
		event.status = v.status;
	}
	if (v.durationMs !== undefined) {
		if (
			typeof v.durationMs !== "number" ||
			!Number.isFinite(v.durationMs) ||
			v.durationMs < 0
		) {
			return null;
		}
		event.durationMs = v.durationMs;
	}
	return event;
}
export function classifyRequest(
	events: readonly DiagnosticEvent[],
): RequestAttribution {
	const ordered = [...events].sort(
		(a, b) =>
			a.timestamp.localeCompare(b.timestamp) ||
			a.eventId.localeCompare(b.eventId),
	);
	const terminal = [...ordered]
		.reverse()
		.find((e) => e.kind === "edge_complete");
	const result: RequestAttribution = {
		version: 1,
		responseSource: terminal?.responseSource ?? "unknown",
		category: "unknown",
		confidence: "unknown",
		service: null,
		code: "unknown",
		evidenceIds: [],
		missingEvidence:
			!terminal ||
			!terminal.status ||
			((terminal.status ?? 0) >= 500 &&
				["unknown", "platform"].includes(terminal.responseSource)),
		streamState: terminal?.streamState ?? "unknown",
	};
	result.missingEvidenceReasons = [
		...(!terminal ? ["edge_record" as const] : []),
		...(terminal && !terminal.status ? ["response_status" as const] : []),
		...(terminal &&
		(terminal.status ?? 0) >= 500 &&
		terminal.responseSource === "unknown"
			? ["handler_response" as const]
			: []),
		...(terminal &&
		(terminal.status ?? 0) >= 500 &&
		terminal.responseSource === "platform"
			? ["platform_failure" as const]
			: []),
		...(terminal?.streamState === "incomplete"
			? ["stream_completion" as const]
			: []),
	];
	const set = (
		event: DiagnosticEvent,
		category: RequestAttribution["category"],
		confidence: RequestAttribution["confidence"],
	) => ({
		...result,
		category,
		confidence,
		service: event.dependency ?? event.service,
		code: event.code,
		evidenceIds: [event.eventId],
		streamState:
			event.streamState === "incomplete"
				? ("incomplete" as const)
				: result.streamState,
	});
	const stream = [...ordered]
		.reverse()
		.find(
			(e) => e.kind === "upstream_stream" || e.kind === "downstream_disconnect",
		);
	if (stream) {
		return set(
			stream,
			stream.kind === "downstream_disconnect"
				? "downstream_disconnect"
				: "transport",
			stream.kind === "downstream_disconnect" ? "confirmed" : "unknown",
		);
	}
	if (terminal?.streamState === "incomplete") {
		return { ...result, missingEvidence: true };
	}
	// An error in a retried attempt or a recovered dependency must not turn success into failure.
	if (terminal?.status && terminal.status < 500) {
		return {
			...result,
			category: "none",
			code: "none",
			confidence: "confirmed",
		};
	}
	const edge = [...ordered]
		.reverse()
		.find(
			(e) =>
				e.kind === "edge_error" ||
				(e.kind === "edge_complete" &&
					e.responseSource === "edge" &&
					(e.status ?? 0) >= 500),
		);
	if (edge && (!terminal || (terminal.status ?? 0) >= 500)) {
		return { ...set(edge, "transport", "confirmed"), responseSource: "edge" };
	}
	const platform = [...ordered]
		.reverse()
		.find(
			(e) =>
				e.kind === "platform_failure" &&
				(!terminal?.attemptId || e.attemptId === terminal.attemptId),
		);
	if (platform && terminal && !terminal.attemptId) {
		return {
			...result,
			missingEvidence: true,
			missingEvidenceReasons: ["conflicting_evidence"],
			evidenceIds: [platform.eventId, terminal.eventId],
		};
	}
	if (
		platform &&
		terminal?.responseSource === "application" &&
		platform.attemptId === terminal.attemptId
	) {
		return {
			...result,
			evidenceIds: [platform.eventId, terminal.eventId],
			missingEvidence: true,
		};
	}
	if (platform && (!terminal || terminal.responseSource !== "application")) {
		result.missingEvidenceReasons = result.missingEvidenceReasons?.filter(
			(reason) => reason !== "platform_failure",
		);
		result.missingEvidence = !!result.missingEvidenceReasons?.length;
		const cause = ordered.find(
			(e) =>
				e.eventId === platform.causeEventId && e.kind === "dependency_failure",
		);
		if (cause) {
			return {
				...set(
					cause,
					"platform_dependency",
					terminal?.responseSource === "platform" ? "confirmed" : "suspected",
				),
				evidenceIds: [platform.eventId, cause.eventId],
			};
		}
		if (platform.causeEventId) {
			return {
				...set(platform, "platform_dependency", "suspected"),
				missingEvidence: true,
				missingEvidenceReasons: ["causal_event"],
			};
		}
		return set(
			platform,
			"platform_runtime",
			terminal?.responseSource === "platform" ? "confirmed" : "suspected",
		);
	}
	const dependency = [...ordered]
		.reverse()
		.find(
			(e) =>
				e.kind === "dependency_failure" &&
				e.phase !== "ingest" &&
				(!terminal?.attemptId || e.attemptId === terminal.attemptId),
		);
	if (dependency && terminal && (terminal.status ?? 0) >= 500) {
		return set(
			dependency,
			["invalid_input", "resource_limit"].includes(dependency.code)
				? "application_input"
				: "platform_dependency",
			"suspected",
		);
	}
	const exception = [...ordered]
		.reverse()
		.find(
			(e) =>
				e.kind === "application_exception" &&
				(!terminal?.attemptId || e.attemptId === terminal.attemptId),
		);
	if (exception) {
		// The runtime stopped the deployment for exceeding its CPU limit: the
		// application's own work, confirmed by the runtime.
		return exception.code === "resource_limit"
			? set(exception, "application_input", "confirmed")
			: set(exception, "application_exception", "unknown");
	}
	if (
		terminal?.responseSource === "application" &&
		(terminal.status ?? 0) >= 500
	) {
		return {
			...result,
			category: "application_response",
			code: "response_5xx",
		};
	}
	return result;
}
export function attributionLabel(value: RequestAttribution): string {
	if (
		value.confidence === "confirmed" &&
		["transport", "platform_dependency", "platform_runtime"].includes(
			value.category,
		)
	) {
		return "Ploy issue";
	}
	if (value.category === "application_response") {
		return "Application response";
	}
	if (value.category === "application_exception") {
		return "Application exception";
	}
	if (value.category === "application_input") {
		return "Application input / limit";
	}
	if (value.category === "downstream_disconnect") {
		return "Client connection closed";
	}
	if (value.category === "none") {
		return "No failure observed";
	}
	return "Cause unknown";
}
