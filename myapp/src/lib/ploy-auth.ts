const PLOY_UI_URL = process.env.PLOY_UI_URL || "http://localhost:3002";
const PLOY_API_URL = process.env.PLOY_API_URL || "http://localhost:4002";
const PLOY_CLIENT_SECRET = process.env.PLOY_CLIENT_SECRET!;
const REDIRECT_URI =
	process.env.PLOY_REDIRECT_URI || "http://localhost:3003/auth/callback";

export function getLoginUrl(state: string): string {
	return `${PLOY_UI_URL}/login?redirect_uri=${encodeURIComponent(REDIRECT_URI)}&state=${state}`;
}

export interface TokenResponse {
	session_token: string;
	user: {
		id: string;
		email: string;
		name: string | null;
	};
	expires_in: number;
}

export async function exchangeCodeForToken(
	code: string,
): Promise<TokenResponse> {
	const response = await fetch(`${PLOY_API_URL}/auth/cross-domain/token`, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({
			code,
			client_secret: PLOY_CLIENT_SECRET,
		}),
	});

	if (!response.ok) {
		const error = await response.json().catch(() => ({}));
		throw new Error(error.message || "Token exchange failed");
	}

	return await response.json();
}

export async function callPloyApi<T = unknown>(
	endpoint: string,
	sessionToken: string,
): Promise<T> {
	const response = await fetch(`${PLOY_API_URL}${endpoint}`, {
		headers: {
			Authorization: `Bearer ${sessionToken}`,
			"Content-Type": "application/json",
		},
	});

	if (!response.ok) {
		throw new Error(`API call failed: ${response.status}`);
	}

	return await response.json();
}
