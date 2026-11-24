export interface AppConfig {
	hosted: boolean;
	signupPaymentRequired: boolean;
	codeStorageEnabled: boolean;
	apiUrl: string;
	apiBackendUrl: string;
	githubUrl: string;
	githubAppName: string;
	discordUrl: string;
	twitterUrl: string;
	docsUrl: string;
	bookCallUrl: string;
	authCallbackUrl: string;
	customDomain: string;
	posthogKey?: string;
	posthogHost?: string;
	crispId?: string;
}

export function getConfig(): AppConfig {
	// Normalize URLs by removing trailing slashes for OAuth compatibility
	const normalizeUrl = (url: string) => url.replace(/\/$/, "");

	const apiUrl = normalizeUrl(process.env.API_URL || "http://localhost:4002");
	const uiUrl = normalizeUrl(process.env.UI_URL || "http://localhost:3002");

	return {
		hosted: process.env.HOSTED === "true",
		signupPaymentRequired:
			(process.env.SIGNUP_PAYMENT_REQUIRED ?? process.env.HOSTED) === "true",
		codeStorageEnabled: process.env.CODE_STORAGE_ENABLED === "true",
		apiUrl,
		apiBackendUrl: normalizeUrl(process.env.API_BACKEND_URL || apiUrl),
		githubUrl: process.env.GITHUB_URL || "https://github.com/meetploy/ploy",
		githubAppName: process.env.GITHUB_APP_NAME || "ploy-test",
		discordUrl: process.env.DISCORD_URL || "https://discord.gg/gcqcZeYWEz",
		twitterUrl: process.env.TWITTER_URL || "https://x.com/ploy",
		docsUrl: normalizeUrl(process.env.DOCS_URL || "http://localhost:3005"),
		bookCallUrl:
			process.env.BOOK_CALL_URL ||
			"mailto:contact@meetploy.com?subject=Ploy%20Enterprise",
		authCallbackUrl: process.env.AUTH_CALLBACK_URL || `${uiUrl}/dashboard`,
		customDomain: process.env.CUSTOM_DOMAIN || "ploy.localtest.me",
		posthogKey: process.env.POSTHOG_KEY,
		posthogHost: process.env.POSTHOG_HOST,
		crispId: process.env.CRISP_ID,
	};
}
