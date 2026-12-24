export type AuthDisplayNameResult =
	| { ok: true; name: string | null }
	| { ok: false; error: string };

export function normalizeAuthDisplayName(
	input: string | null,
): AuthDisplayNameResult {
	return { ok: true, name: input };
}

export function authAppName(
	_displayName: string | null | undefined,
	projectName: string,
): string {
	return projectName;
}
