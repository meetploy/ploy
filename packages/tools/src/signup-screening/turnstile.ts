import { logger } from "@meetploy/logger";

const SITEVERIFY_URL =
	"https://challenges.cloudflare.com/turnstile/v0/siteverify";
const VERIFY_TIMEOUT_MS = 5000;

/** A human-verification challenge a project's sign-up must pass. */
export interface HumanChallenge {
	/** Public Turnstile site key the browser renders the widget with. */
	siteKey: string;
	/** Whether a widget token is valid. Never throws. */
	verify: (token: string, clientIp: string | null) => Promise<boolean>;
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

/**
 * Checks a Turnstile token with Cloudflare. A token Cloudflare rejects fails;
 * an unreachable or erroring Cloudflare passes, like the other sign-up checks,
 * so an outage never blocks sign-ups.
 */
export async function verifyTurnstileToken(
	secret: string,
	token: string,
	clientIp: string | null,
	fetcher: typeof fetch = fetch,
): Promise<boolean> {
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
		return true;
	}
	if (!response.ok) {
		logger.warn("Turnstile verification unavailable", {
			status: response.status,
		});
		return true;
	}
	const result = (await response.json().catch(() => null)) as {
		success?: unknown;
		"error-codes"?: unknown;
	} | null;
	if (!result) {
		return true;
	}
	if (result.success === true) {
		return true;
	}
	const codes = Array.isArray(result["error-codes"])
		? result["error-codes"].map(String)
		: [];
	// Ploy's own misconfiguration, not the visitor's fault.
	if (
		codes.includes("missing-input-secret") ||
		codes.includes("invalid-input-secret") ||
		codes.includes("internal-error")
	) {
		logger.warn("Turnstile verification misconfigured", { codes });
		return true;
	}
	return false;
}

/** The project's Turnstile challenge, or null while it is not required. */
export function turnstileChallenge(
	projectId: string,
	env: TurnstileEnv = process.env,
): HumanChallenge | null {
	if (!isTurnstileEnabledFor(projectId, env)) {
		return null;
	}
	const siteKey = env.AUTH_TURNSTILE_SITE_KEY?.trim() ?? "";
	const secret = env.AUTH_TURNSTILE_SECRET_KEY?.trim() ?? "";
	return {
		siteKey,
		verify: (token, clientIp) => verifyTurnstileToken(secret, token, clientIp),
	};
}
