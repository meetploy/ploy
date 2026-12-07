const CALLBACK_BASE = "https://callback.meetploy.local";

function hasControlCharacter(value: string): boolean {
	for (let index = 0; index < value.length; index++) {
		const codeUnit = value.charCodeAt(index);
		if (codeUnit <= 31 || codeUnit === 127) {
			return true;
		}
	}
	return false;
}

export function getSafeCallbackUrl(
	value: string | null | undefined,
	fallback = "/dashboard",
): string {
	if (!value || !value.startsWith("/") || value.startsWith("//")) {
		return fallback;
	}
	if (value.includes("\\") || hasControlCharacter(value)) {
		return fallback;
	}

	try {
		const url = new URL(value, CALLBACK_BASE);
		if (url.origin !== CALLBACK_BASE) {
			return fallback;
		}
		return `${url.pathname}${url.search}${url.hash}`;
	} catch {
		return fallback;
	}
}

export function toAbsoluteCallbackUrl(path: string, origin: string): string {
	return new URL(path, origin).toString();
}
