/**
 * Common browser user agent patterns for identifying real browser traffic.
 * Used to filter out bots, crawlers, and non-browser requests for pageview counting.
 *
 * Exported as case-insensitive regex alternation sources so the same patterns
 * can be used both as JS RegExps and as Postgres `~*` / `!~*` operands.
 */
export const BROWSER_UA_PATTERN =
	"mozilla|chrome|safari|firefox|edge|opera|msie|trident";

/**
 * Bot/crawler patterns to exclude from pageview counting.
 */
export const BOT_UA_PATTERN =
	"bot|crawl|spider|slurp|googlebot|bingbot|yandex|baidu|duckduck|facebookexternalhit|twitterbot|linkedinbot|whatsapp|telegrambot|discordbot|slack|curl|wget|python|java|php|ruby|perl|go-http|node-fetch|axios|postman|insomnia|httpie";

/** The browser family of a user agent, or `Other`. */
export function browserFamily(userAgent: string): string {
	return /edg(e|a|ios)?\//i.test(userAgent)
		? "Edge"
		: /opr\/|opera/i.test(userAgent)
			? "Opera"
			: /samsungbrowser/i.test(userAgent)
				? "Samsung Internet"
				: /firefox|fxios/i.test(userAgent)
					? "Firefox"
					: /chrome|crios|chromium/i.test(userAgent)
						? "Chrome"
						: /safari/i.test(userAgent)
							? "Safari"
							: "Other";
}

function operatingSystem(userAgent: string): string | null {
	return /iphone|ipad|ipod/i.test(userAgent)
		? "iOS"
		: /android/i.test(userAgent)
			? "Android"
			: /windows/i.test(userAgent)
				? "Windows"
				: /macintosh|mac os x/i.test(userAgent)
					? "macOS"
					: /\bcros\b/i.test(userAgent)
						? "ChromeOS"
						: /linux/i.test(userAgent)
							? "Linux"
							: null;
}

/**
 * A short name a person recognizes their device by, e.g. `Chrome on macOS`.
 * Other clients keep their leading product token, e.g. `MyApp/2.1`.
 */
export function describeUserAgent(
	userAgent: string | null | undefined,
): string | null {
	const value = userAgent?.trim().slice(0, 1024);
	if (!value) {
		return null;
	}
	const browser = browserFamily(value);
	if (browser === "Other") {
		return /^[\w.-]+(?:\/[\w.-]+)?/.exec(value)?.[0].slice(0, 60) ?? null;
	}
	const system = operatingSystem(value);
	return system ? `${browser} on ${system}` : browser;
}

const BROWSER_REGEX = new RegExp(BROWSER_UA_PATTERN, "i");
const BOT_REGEX = new RegExp(BOT_UA_PATTERN, "i");

/**
 * Check if a user agent string represents a real browser.
 * Returns true for common browser user agents, false for bots and non-browser clients.
 */
export function isBrowserUserAgent(ua: string | undefined | null): boolean {
	if (!ua) {
		return false;
	}

	// First check if it matches any bot patterns
	if (BOT_REGEX.test(ua)) {
		return false;
	}

	// Then check if it matches any browser patterns
	return BROWSER_REGEX.test(ua);
}
