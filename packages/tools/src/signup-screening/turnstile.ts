import { redisClient } from "@meetploy/cache";
import { logger } from "@meetploy/logger";

import { cacheSeconds } from "./cache-seconds.js";

const SITEVERIFY_URL =
	"https://challenges.cloudflare.com/turnstile/v0/siteverify";
const VERIFY_TIMEOUT_MS = 5000;

/** A human-verification challenge a project's sign-up must pass. */
export interface HumanChallenge {
	/** Public Turnstile site key the browser renders the widget with. */
	siteKey: string;
	/** Whether a widget token is valid. Never throws. */
	verify: (token: string, clientIp: string | null) => Promise<boolean>;
	/** Whether a request without a token is refused. Never throws. */
	enforced: () => Promise<boolean>;
}

/**
 * Reads `AUTH_TURNSTILE_SITE_KEY`, `AUTH_TURNSTILE_SECRET_KEY` and
 * `AUTH_TURNSTILE_PROJECT_IDS` (comma-separated project IDs that require the
 * challenge, or `*` for all).
 */
export type TurnstileEnv = Record<string, string | undefined>;

/**
 * Whether Turnstile is required for a project: both keys are set and the
 * project is listed in `AUTH_TURNSTILE_PROJECT_IDS`. Off unless configured.
 */
export function isTurnstileEnabledFor(
	projectId: string,
	env: TurnstileEnv = process.env,
): boolean {
	if (!env.AUTH_TURNSTILE_SITE_KEY?.trim()) {
		return false;
	}
	if (!env.AUTH_TURNSTILE_SECRET_KEY?.trim()) {
		return false;
	}
	const projects = (env.AUTH_TURNSTILE_PROJECT_IDS ?? "")
		.split(",")
		.map((id) => id.trim())
		.filter(Boolean);
	return projects.includes("*") || projects.includes(projectId);
}

export type TurnstileVerdict = "valid" | "invalid" | "unavailable";

/**
 * Asks Cloudflare about a Turnstile token: `invalid` when Cloudflare rejects
 * it, `unavailable` when Cloudflare cannot be reached or Ploy's secret is
 * misconfigured (neither is the visitor's fault).
 */
export async function checkTurnstileToken(
	secret: string,
	token: string,
	clientIp: string | null,
	fetcher: typeof fetch = fetch,
): Promise<TurnstileVerdict> {
	const form = new URLSearchParams({ secret, response: token });
	if (clientIp) {
		form.set("remoteip", clientIp);
	}
	let response: Response;
	try {
		response = await fetcher(SITEVERIFY_URL, {
			method: "POST",
			body: form,
			signal: AbortSignal.timeout(VERIFY_TIMEOUT_MS),
		});
	} catch (error) {
		logger.warn("Turnstile verification unavailable", { error });
		return "unavailable";
	}
	if (!response.ok) {
		logger.warn("Turnstile verification unavailable", {
			status: response.status,
		});
		return "unavailable";
	}
	const result = (await response.json().catch(() => null)) as {
		success?: unknown;
		"error-codes"?: unknown;
	} | null;
	if (!result) {
		return "unavailable";
	}
	if (result.success === true) {
		return "valid";
	}
	const codes = Array.isArray(result["error-codes"])
		? result["error-codes"].map(String)
		: [];
	if (
		codes.includes("missing-input-secret") ||
		codes.includes("invalid-input-secret") ||
		codes.includes("internal-error")
	) {
		logger.warn("Turnstile verification misconfigured", { codes });
		return "unavailable";
	}
	return "invalid";
}

/**
 * Whether a token passes: only a token Cloudflare rejects fails, so an outage
 * never blocks sign-ups, like the other sign-up checks.
 */
export async function verifyTurnstileToken(
	secret: string,
	token: string,
	clientIp: string | null,
	fetcher: typeof fetch = fetch,
): Promise<boolean> {
	return (
		(await checkTurnstileToken(secret, token, clientIp, fetcher)) !== "invalid"
	);
}

/** Where a deployment's "sends Turnstile tokens" mark is kept. */
export interface TurnstileActivationStore {
	get: (key: string) => Promise<string | null>;
	set: (key: string, value: string, mode: "EX", seconds: number) => unknown;
}

/** How long a deployment stays enforced after its last valid token. */
const ACTIVATION_TTL_SECONDS = 30 * 24 * 60 * 60;

export function turnstileActivationKey(deploymentId: string): string {
	return `ploy-auth:turnstile-active:${deploymentId}`;
}

/**
 * The project's Turnstile challenge, or null while it is off for the project.
 *
 * Turning Turnstile on must never lock sign-ups out of a frontend that does
 * not render the widget yet. So a request without a token is only refused
 * once the serving deployment has sent a valid token: a deployment whose
 * sign-up page renders the widget enforces it, an older one (or a rollback)
 * keeps working until its own pages send tokens. A token that is present is
 * always checked.
 */
export function turnstileChallenge(
	projectId: string,
	deploymentId: string,
	env: TurnstileEnv = process.env,
	store: TurnstileActivationStore = redisClient,
	fetcher: typeof fetch = fetch,
): HumanChallenge | null {
	if (!isTurnstileEnabledFor(projectId, env)) {
		return null;
	}
	const siteKey = env.AUTH_TURNSTILE_SITE_KEY?.trim() ?? "";
	const secret = env.AUTH_TURNSTILE_SECRET_KEY?.trim() ?? "";
	const key = turnstileActivationKey(deploymentId);
	return {
		siteKey,
		verify: async (token, clientIp) => {
			const verdict = await checkTurnstileToken(
				secret,
				token,
				clientIp,
				fetcher,
			);
			if (verdict === "valid") {
				try {
					await store.set(key, "1", "EX", cacheSeconds(ACTIVATION_TTL_SECONDS));
				} catch (error) {
					logger.warn("Could not record Turnstile activation", { error });
				}
			}
			return verdict !== "invalid";
		},
		enforced: async () => {
			try {
				return (await store.get(key)) !== null;
			} catch (error) {
				logger.warn("Could not read Turnstile activation", { error });
				return false;
			}
		},
	};
}
