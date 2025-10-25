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

		if (hostname === "localhost" || hostname === "127.0.0.1") {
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
