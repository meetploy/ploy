import { accountChangedError } from "./errors.js";

import type { AuthRuntime, StoredUser } from "./types.js";

/**
 * The user behind a session, passkey or linked provider, read together with
 * it. Undefined once the row was removed or the session was revoked, so `user`
 * never shows a later state of the account than the row was valid for.
 */
export async function findUserOf(
	rt: AuthRuntime,
	table: "sessions" | "passkeys" | "identities",
	id: string,
): Promise<StoredUser | undefined> {
	const [user] = await rt.store.query<StoredUser>(
		`SELECT u.* FROM ${rt.tables.users} u
		 JOIN ${rt.tables[table]} r ON r.user_id = u.id
		 WHERE r.id = ?${table === "sessions" ? " AND r.revoked = 0" : ""}`,
		[id],
	);
	return user;
}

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
		throw accountChangedError();
	}
}
