import { log } from "./logger.js";

import type { SqliteDatabase } from "./sqlite-db.js";
import type { PloyConfig } from "@/config/ploy-config.js";

/** Every setting still has the value a new database starts with. */
const UNTOUCHED = `session_token_expiry = 604800
	AND session_update_age = 86400
	AND session_max_lifetime IS NULL
	AND session_cookie_cache_max_age = 0
	AND allow_signups = 1
	AND require_email_verification = 1
	AND require_name = 0
	AND email_templates IS NULL
	AND cookie_domain IS NULL`;

function toColumn(value: boolean | undefined): number | null {
	return typeof value === "boolean" ? Number(value) : null;
}

/**
 * Takes `allow_signups` and `require_email_verification` from ploy.yaml the
 * first time a local database runs with `auth`, as a deployment does for a new
 * auth setup. After that the local dashboard decides.
 *
 * Databases from before this existed are seeded too, unless a setting differs
 * from its default: then someone used the dashboard, and their choice stays.
 */
export function seedAuthSettings(
	db: SqliteDatabase,
	auth: NonNullable<PloyConfig["auth"]>,
): void {
	const allowSignups = toColumn(auth.allow_signups);
	const requireVerification = toColumn(auth.require_email_verification);
	const { changes } = db
		.prepare(
			`UPDATE auth_settings SET
				allow_signups = COALESCE(?, allow_signups),
				require_email_verification = COALESCE(?, require_email_verification)
			WHERE id = 1 AND seeded = 0 AND ${UNTOUCHED}`,
		)
		.run(allowSignups, requireVerification);
	db.prepare(
		"UPDATE auth_settings SET seeded = 1 WHERE id = 1 AND seeded = 0",
	).run();
	if (changes > 0 && (allowSignups ?? requireVerification) !== null) {
		log(
			"Ploy Auth settings taken from ploy.yaml. From now on, change them in the dashboard.",
		);
	}
}
