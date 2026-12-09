/**
 * Fields the sign-up form shows besides email and password. A project that
 * requires a name always gets a name field, even when `fields` omits it, so
 * sign-up cannot fail with `name_required` and no way to fix it.
 */
export function signUpFields(
	fields: readonly string[],
	requireName: boolean,
): string[] {
	return requireName && !fields.includes("name")
		? ["name", ...fields]
		: [...fields];
}

/** Trimmed values of the shown fields, or undefined when there are none. */
export function signUpMetadata(
	fields: readonly string[],
	values: Record<string, string>,
): Record<string, string> | undefined {
	if (fields.length === 0) {
		return undefined;
	}
	const metadata: Record<string, string> = {};
	for (const field of fields) {
		metadata[field] = (values[field] ?? "").trim();
	}
	return metadata;
}

/** Client-side check matching the server's `name_required` rule. */
export function signUpFieldsError(
	values: Record<string, string>,
	requireName: boolean,
): string | null {
	return requireName && !values.name?.trim() ? "Enter your name" : null;
}
