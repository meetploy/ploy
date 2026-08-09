export interface AppConfig {
	hosted: boolean;
	apiUrl: string;
	apiBackendUrl: string;
	uiUrl: string;
}

export function getConfig(): AppConfig {
	const normalizeUrl = (url: string) => url.replace(/\/$/, "");

	const apiUrl = normalizeUrl(process.env.API_URL || "http://localhost:4002");

	return {
		hosted: process.env.HOSTED === "true",
		apiUrl,
		apiBackendUrl: normalizeUrl(process.env.API_BACKEND_URL || apiUrl),
		uiUrl: normalizeUrl(process.env.UI_URL || "http://localhost:3002"),
	};
}
