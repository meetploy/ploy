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
	"bot|crawl|spider|slurp|googlebot|bingbot|yandex|baidu|duckduck|facebookexternalhit|twitterbot|linkedinbot|whatsapp|telegrambot|discordbot|slack|curl|wget|python|java|php|ruby|perl|go-http|node-fetch|axios|postman|insomnia|httpie|headless|lighthouse|phantomjs|selenium|webdriver|puppeteer|playwright|pingdom|uptime|monitor|scanner|preview";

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
