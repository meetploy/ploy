const IPV4_REGEX =
	/^(?:(?:25[0-5]|2[0-4][0-9]|[01]?[0-9][0-9]?)\.){3}(?:25[0-5]|2[0-4][0-9]|[01]?[0-9][0-9]?)$/;
const IPV6_REGEX =
	/^(?:[0-9a-fA-F]{1,4}:){7}[0-9a-fA-F]{1,4}$|^::(?:[0-9a-fA-F]{1,4}:){0,6}[0-9a-fA-F]{1,4}$|^[0-9a-fA-F]{1,4}::(?:[0-9a-fA-F]{1,4}:){0,5}[0-9a-fA-F]{1,4}$|^(?:[0-9a-fA-F]{1,4}:){1,6}:$|^:(?::[0-9a-fA-F]{1,4}){1,7}$/;

export function isIpAddress(hostname: string): boolean {
	return IPV4_REGEX.test(hostname) || IPV6_REGEX.test(hostname);
}

export function shouldLogRequest(url: string): boolean {
	if (url.startsWith("http://internal")) {
		return false;
	}

	try {
		const parsedUrl = new URL(url);
		const hostname = parsedUrl.hostname;

		if (hostname === "localhost") {
			return false;
		}

		if (isIpAddress(hostname)) {
			return false;
		}

		return true;
	} catch {
		return false;
	}
}

export function getUiUrl(logger?: { warn: (message: string) => void }): string {
	const uiUrl = process.env.UI_URL;
	if (!uiUrl) {
		logger?.warn("UI_URL environment variable is not set, using fallback");
		return "http://localhost:3002";
	}
	try {
		const validatedUrl = new URL(uiUrl);
		return validatedUrl.origin;
	} catch (err) {
		logger?.warn(
			`Invalid UI_URL environment variable: ${err instanceof Error ? err.message : String(err)}. Using fallback.`,
		);
		return "http://localhost:3002";
	}
}
