import { setTimeout as sleep } from "node:timers/promises";

import { addLogEntry } from "@/utils/add-log-entry.js";

import { logger } from "@meetploy/logger";
import { BuildLogLevel } from "@meetploy/shared/build-enums";

/**
 * The build preflight: before a dynamic deployment is marked successful, the
 * handler loads it through the code path that serves it and runs its startup
 * (module evaluation, env assembly, startup CPU limit). A deployment that
 * cannot start fails here instead of answering every request with a 500 once
 * it is promoted.
 */

const ATTEMPTS = 3;
const ATTEMPT_TIMEOUT_MS = 60_000;
const RETRY_DELAY_MS = 2_000;

export interface PreflightTarget {
	projectId: string;
	deploymentId: string;
}

export type PreflightVerdict =
	| { kind: "started" }
	| { kind: "skipped" }
	/** The deployment itself cannot start. */
	| { kind: "failed"; error: string }
	/** The check could not run, so nothing is known about the deployment. */
	| { kind: "unverified"; reason: string };

export interface PreflightOptions {
	/** Base URL of the handler's preflight socket; HANDLER_PREFLIGHT_URL by default. */
	url?: string;
	fetch?: typeof fetch;
	attempts?: number;
	timeoutMs?: number;
	retryDelayMs?: number;
}

/** Fails the deployment; the message is what its build log shows. */
export class DeploymentPreflightError extends Error {
	public constructor(message: string) {
		super(message);
		this.name = "DeploymentPreflightError";
	}
}

export function preflightUrl(): string | undefined {
	return process.env.HANDLER_PREFLIGHT_URL?.trim() || undefined;
}

async function readBody(
	response: Response,
): Promise<{ outcome?: string; error?: string } | null> {
	try {
		const body: unknown = await response.json();
		return typeof body === "object" && body !== null
			? (body as { outcome?: string; error?: string })
			: null;
	} catch {
		return null;
	}
}

function describeError(error: unknown): string {
	if (error instanceof Error) {
		const cause =
			error.cause instanceof Error ? `: ${error.cause.message}` : "";
		return `${error.message}${cause}`;
	}
	return String(error);
}

/**
 * Asks the handler to start the deployment. Only a definitive answer from the
 * handler fails it; an unreachable handler or a platform failure (5xx) is
 * retried and otherwise reported as unverified.
 */
export async function requestDeploymentPreflight(
	baseUrl: string,
	target: PreflightTarget,
	options: PreflightOptions = {},
): Promise<PreflightVerdict> {
	const fetchImpl = options.fetch ?? fetch;
	const attempts = options.attempts ?? ATTEMPTS;
	const timeoutMs = options.timeoutMs ?? ATTEMPT_TIMEOUT_MS;
	const retryDelayMs = options.retryDelayMs ?? RETRY_DELAY_MS;
	const url = `${baseUrl.replace(/\/+$/, "")}/preflight`;
	let reason = "no attempt was made";

	for (let attempt = 1; attempt <= attempts; attempt++) {
		if (attempt > 1) {
			await sleep(retryDelayMs * (attempt - 1));
		}
		let response: Response;
		try {
			response = await fetchImpl(url, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify(target),
				signal: AbortSignal.timeout(timeoutMs),
			});
		} catch (error) {
			if (error instanceof Error && error.name === "TimeoutError") {
				// A load that hangs would hang again; don't hold the build for it.
				return {
					kind: "unverified",
					reason: `the handler did not answer within ${String(timeoutMs / 1000)}s`,
				};
			}
			// The cause names internal addresses, so it stays out of the build log.
			logger.warn("Deployment preflight request failed", {
				...target,
				attempt,
				error: describeError(error),
			});
			reason = "the handler is unreachable";
			continue;
		}

		const body = await readBody(response);
		if (response.ok) {
			return body?.outcome === "skipped"
				? { kind: "skipped" }
				: { kind: "started" };
		}
		if (response.status === 422 && body?.outcome === "startup_failed") {
			return {
				kind: "failed",
				error: body.error ?? "the worker failed to start",
			};
		}
		reason = `the handler answered ${String(response.status)}${body?.error ? ` (${body.error})` : ""}`;
		if (response.status < 500 && response.status !== 429) {
			return { kind: "unverified", reason };
		}
	}

	return { kind: "unverified", reason };
}

/**
 * Runs the preflight for an uploaded dynamic deployment and throws a
 * {@link DeploymentPreflightError} when it cannot start. Without a configured
 * preflight URL the check is off.
 */
export async function verifyDeploymentStarts(
	target: PreflightTarget,
	options: PreflightOptions = {},
): Promise<void> {
	const baseUrl = options.url ?? preflightUrl();
	if (!baseUrl) {
		return;
	}

	addLogEntry(
		target.deploymentId,
		BuildLogLevel.INFO,
		"Starting the deployment to verify that it loads...",
	);
	const verdict = await requestDeploymentPreflight(baseUrl, target, options);
	logger.info("Deployment preflight finished", {
		...target,
		verdict: verdict.kind,
	});

	switch (verdict.kind) {
		case "started":
			addLogEntry(
				target.deploymentId,
				BuildLogLevel.INFO,
				"Deployment started successfully.",
			);
			return;
		case "skipped":
			return;
		case "failed":
			throw new DeploymentPreflightError(
				`The worker failed to start, so this deployment would answer every request with an error. It was not promoted; the previous deployment keeps serving traffic.\n\n${verdict.error}`,
			);
		case "unverified":
			logger.warn("Deployment preflight could not run", {
				...target,
				reason: verdict.reason,
			});
			addLogEntry(
				target.deploymentId,
				BuildLogLevel.WARNING,
				`Could not verify that the deployment starts: ${verdict.reason}. Deploying without the check.`,
			);
	}
}
