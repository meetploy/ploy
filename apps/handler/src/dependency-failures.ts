// Trusted evidence of platform dependency failures during a worker invocation.
//
// The service-unavailable response a customer worker returns when the db
// service fails is built inside the customer isolate, so its status and body
// prove nothing: customer code can produce the same response. The handler
// instead records, on its own side of the PloyScopedService loopback, which
// calls to a platform service failed for which invocation attempt, and the
// dispatcher reads that record when the attempt answers 503.

import { DB_BUDGET_HEADER } from "@meetploy/shared";

import type { DiagnosticService } from "@meetploy/shared";

export interface DependencyFailure {
	service: DiagnosticService;
	code: "timeout" | "connection_failed";
}

interface OpenAttempt {
	deploymentId: string;
	failure?: DependencyFailure;
}

export class DependencyFailures {
	private readonly attempts = new Map<string, OpenAttempt>();

	/** Starts accepting evidence for an attempt the dispatcher is invoking. */
	open(attemptId: string, deploymentId: string): void {
		this.attempts.set(attemptId, { deploymentId });
	}

	close(attemptId: string): void {
		this.attempts.delete(attemptId);
	}

	failure(attemptId: string): DependencyFailure | undefined {
		return this.attempts.get(attemptId)?.failure;
	}

	/**
	 * Records a failure for an open attempt of the same deployment. Calls for
	 * unknown or closed attempts, or carrying another deployment's attempt ID,
	 * are ignored.
	 */
	record(
		attemptId: string | null,
		deploymentId: string,
		failure: DependencyFailure,
	): void {
		const attempt = attemptId ? this.attempts.get(attemptId) : undefined;
		if (attempt?.deploymentId === deploymentId && !attempt.failure) {
			attempt.failure = failure;
		}
	}

	/**
	 * Calls a platform service with a handler-side timeout and records the
	 * failures this side observed itself, including a timeout the service
	 * reports in its own answer. A call the worker cancels is not evidence: the
	 * worker controls when that happens.
	 *
	 * The timeout travels with the request, replacing anything the worker set,
	 * so the DB service can answer before it runs out.
	 */
	async fetch(
		request: Request,
		deploymentId: string,
		service: DiagnosticService,
		timeoutMs: number,
		send: (request: Request) => Promise<Response>,
	): Promise<Response> {
		const attemptId = request.headers.get("X-Ploy-Attempt-Id");
		const controller = new AbortController();
		let timedOut = false;
		const timer = setTimeout(() => {
			timedOut = true;
			controller.abort();
		}, timeoutMs);
		try {
			const headers = new Headers(request.headers);
			headers.set(DB_BUDGET_HEADER, String(timeoutMs));
			const response = await send(
				new Request(request, { headers, signal: controller.signal }),
			);
			if (response.headers.get("X-Ploy-Error-Code") === "timeout") {
				this.record(attemptId, deploymentId, { service, code: "timeout" });
			}
			return response;
		} catch (error) {
			if (timedOut) {
				this.record(attemptId, deploymentId, { service, code: "timeout" });
				throw new Error(
					`${service} service did not respond within ${String(timeoutMs)} ms`,
				);
			}
			if (!isAbortError(error)) {
				this.record(attemptId, deploymentId, {
					service,
					code: "connection_failed",
				});
			}
			throw error;
		} finally {
			clearTimeout(timer);
		}
	}
}

function isAbortError(error: unknown): boolean {
	return (
		error instanceof Error &&
		(error.name === "AbortError" || error.name === "TimeoutError")
	);
}

export const dependencyFailures = new DependencyFailures();
