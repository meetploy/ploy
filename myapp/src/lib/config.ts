export const config = {
	appUrl: process.env.NEXT_PUBLIC_APP_URL || "http://localhost:3003",
	ploy: {
		clientId: process.env.PLOY_CLIENT_ID || "ploy_myapp_client",
		clientSecret:
			process.env.PLOY_CLIENT_SECRET || "ploy_myapp_secret_change_this",
		redirectUri:
			process.env.PLOY_REDIRECT_URI ||
			"http://localhost:3003/api/auth/callback/ploy",
		authorizeUrl:
			process.env.PLOY_AUTHORIZE_URL || "http://localhost:4002/oauth/authorize",
		tokenUrl: process.env.PLOY_TOKEN_URL || "http://localhost:4002/oauth/token",
		userinfoUrl:
			process.env.PLOY_USERINFO_URL || "http://localhost:4002/oauth/userinfo",
	},
};
