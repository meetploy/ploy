import { AuthHttpError } from "./errors.js";

import type { AuthRuntime, StoredUser } from "./types.js";

/**
 * Store something that signs a user in: a session, a linked provider or a
 * passkey. An account starts over when its owner proves the address, so the
 * row is only written while the account is still as verified as when `user` was
 * read; otherwise the request has to start again.
 */
export async function insertForUser(
	rt: AuthRuntime,
	user: Pick<StoredUser, "id" | "email_verified">,
	table: string,
	row: { id: string } & Record<string, unknown>,
): Promise<void> {
	const columns = Object.keys(row);
	await rt.store.execute(
		`INSERT INTO ${table} (${columns.join(", ")})
		 SELECT ${columns.map(() => "?").join(", ")}
		 WHERE EXISTS (SELECT 1 FROM ${rt.tables.users} WHERE id = ? AND email_verified = ?)`,
		[...Object.values(row), user.id, user.email_verified],
	);
	const [stored] = await rt.store.query<{ id: string }>(
		`SELECT id FROM ${table} WHERE id = ?`,
		[row.id],
	);
	if (!stored) {
		throw new AuthHttpError(
			401,
			"Your account changed while you were signing in. Sign in again.",
			"unauthorized",
		);
	}
}
