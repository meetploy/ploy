/**
 * Common browser user agent patterns for identifying real browser traffic.
 * Used to filter out bots, crawlers, and non-browser requests for pageview counting.
 */
const BROWSER_PATTERNS = [
	/mozilla/i,
	/chrome/i,
	/safari/i,
	/firefox/i,
	/edge/i,
	/opera/i,
	/msie/i,
	/trident/i,
];

/**
 * Bot/crawler patterns to exclude from pageview counting.
 */
const BOT_PATTERNS = [
	/bot/i,
	/crawl/i,
	/spider/i,
	/slurp/i,
	/googlebot/i,
	/bingbot/i,
	/yandex/i,
	/baidu/i,
	/duckduck/i,
	/facebookexternalhit/i,
	/twitterbot/i,
	/linkedinbot/i,
	/whatsapp/i,
	/telegrambot/i,
	/discordbot/i,
	/slack/i,
	/curl/i,
	/wget/i,
	/python/i,
	/java/i,
	/php/i,
	/ruby/i,
	/perl/i,
	/go-http/i,
	/node-fetch/i,
	/axios/i,
	/postman/i,
	/insomnia/i,
	/httpie/i,
];

/**
 * Check if a user agent string represents a real browser.
 * Returns true for common browser user agents, false for bots and non-browser clients.
 */
export function isBrowserUserAgent(ua: string | undefined | null): boolean {
	if (!ua) {
		return false;
	}

	// First check if it matches any bot patterns
	if (BOT_PATTERNS.some((pattern) => pattern.test(ua))) {
		return false;
	}

	// Then check if it matches any browser patterns
	return BROWSER_PATTERNS.some((pattern) => pattern.test(ua));
}
