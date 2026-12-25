/** A unique id. Unlike a timestamp, two created in the same millisecond differ. */
export function createId(): string {
	return crypto.randomUUID();
}
