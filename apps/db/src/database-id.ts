const DELETABLE_DATABASE_ID = /^[A-Za-z0-9_-]+$/;

/**
 * Database IDs are short IDs. Deleting storage removes a directory named after
 * the ID, so anything that could leave or name the parent (".", "..", "/",
 * "\") is refused, even where a looser check would let it through.
 */
export function isDeletableDatabaseId(databaseId: string): boolean {
	return DELETABLE_DATABASE_ID.test(databaseId);
}
