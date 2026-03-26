/**
 * Login Command
 *
 * Authenticates the user via browser-based OAuth flow:
 * 1. Starts a local HTTP server to receive the callback
 * 2. Opens the browser to the OAuth authorize endpoint
 * 3. Exchanges the authorization code for an access token
 * 4. Stores the token in ~/.ploy/config.json
 */

import { exec } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
	createServer,
	type Server,
	type IncomingMessage,
	type ServerResponse,
} from "node:http";
import { URL } from "node:url";

import { setAuthToken, getApiUrl, getConfigFile } from "@/lib/config.js";

// OAuth configuration
const OAUTH_CLIENT_ID = "ploy-cli";
const CALLBACK_PORT = 9876;
const CALLBACK_HOST = "127.0.0.1";

interface TokenResponse {
	access_token: string;
	token_type: string;
	expires_in: number;
}

interface LoginCommandOptions {
	apiUrl?: string;
}

export function printLoginHelp() {
	console.log("Usage: ploy login [options]");
	console.log("");
	console.log("Authenticate with the Ploy API via browser");
	console.log("");
	console.log("Options:");
	console.log(
		"  --api-url <url>  API base URL (default: https://api.meetploy.com)",
	);
	console.log("  -h, --help       Show this help message");
	console.log("");
	console.log("This command will:");
	console.log("  1. Open your browser to authenticate");
	console.log("  2. Store the access token in ~/.ploy/config.json");
	console.log("");
	console.log("Environment Variables:");
	console.log("  PLOY_API_URL     API base URL (alternative to --api-url)");
}

export function parseLoginArgs(args: string[]): LoginCommandOptions {
	const options: LoginCommandOptions = {};

	for (let i = 0; i < args.length; i++) {
		const arg = args[i];

		if (arg === "--api-url") {
			const nextArg = args[i + 1];
			if (!nextArg || nextArg.startsWith("-")) {
				console.error("Error: --api-url requires a value");
				process.exit(1);
			}
			options.apiUrl = nextArg;
			i++;
		} else if (arg === "-h" || arg === "--help") {
			printLoginHelp();
			process.exit(0);
		}
	}

	return options;
}

function openBrowser(url: string): void {
	const platform = process.platform;
	let command: string;

	if (platform === "darwin") {
		command = `open "${url}"`;
	} else if (platform === "win32") {
		command = `start "" "${url}"`;
	} else {
		// Linux and others
		command = `xdg-open "${url}"`;
	}

	exec(command, (error) => {
		if (error) {
			console.log("");
			console.log("Could not open browser automatically.");
			console.log("Please open the following URL manually:");
			console.log("");
			console.log(`  ${url}`);
			console.log("");
		}
	});
}

function generateState(): string {
	return randomBytes(16).toString("hex");
}

async function exchangeCodeForToken(
	apiUrl: string,
	code: string,
	redirectUri: string,
): Promise<TokenResponse> {
	const tokenUrl = `${apiUrl}/oauth/token`;

	const response = await fetch(tokenUrl, {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
		},
		body: JSON.stringify({
			grant_type: "authorization_code",
			code,
			redirect_uri: redirectUri,
			client_id: OAUTH_CLIENT_ID,
			// Note: client_secret may not be needed for public clients
		}),
	});

	if (!response.ok) {
		const errorBody = await response.text();
		throw new Error(
			`Token exchange failed: ${String(response.status)} - ${errorBody}`,
		);
	}

	return (await response.json()) as TokenResponse;
}

interface CallbackServerResult {
	tokenPromise: Promise<TokenResponse>;
	waitForListening: Promise<void>;
}

function createCallbackServer(
	expectedState: string,
	apiUrl: string,
): CallbackServerResult {
	let server: Server | null = null;
	let resolveListening: () => void;
	let rejectListening: (err: Error) => void;

	const waitForListening = new Promise<void>((resolve, reject) => {
		resolveListening = resolve;
		rejectListening = reject;
	});

	const tokenPromise = new Promise<TokenResponse>((resolve, reject) => {
		const timeout = setTimeout(
			() => {
				if (server) {
					server.close();
				}
				reject(
					new Error("Login timeout - no response received within 5 minutes"),
				);
			},
			5 * 60 * 1000,
		);

		server = createServer((req: IncomingMessage, res: ServerResponse) => {
			void (async () => {
				const reqUrl = new URL(
					req.url ?? "/",
					`http://${CALLBACK_HOST}:${String(CALLBACK_PORT)}`,
				);

				if (reqUrl.pathname !== "/callback") {
					res.writeHead(404);
					res.end("Not found");
					return;
				}

				const code = reqUrl.searchParams.get("code");
				const state = reqUrl.searchParams.get("state");
				const error = reqUrl.searchParams.get("error");
				const errorDescription = reqUrl.searchParams.get("error_description");

				if (error) {
					clearTimeout(timeout);
					res.writeHead(400, { "Content-Type": "text/html" });
					res.end(`
					<!DOCTYPE html>
					<html>
						<head><title>Login Failed</title></head>
						<body style="font-family: system-ui; padding: 40px; text-align: center;">
							<h1>Login Failed</h1>
							<p>Error: ${error}</p>
							<p>${errorDescription ?? ""}</p>
							<p>You can close this window.</p>
						</body>
					</html>
				`);
					server?.close();
					reject(
						new Error(`OAuth error: ${error} - ${errorDescription ?? ""}`),
					);
					return;
				}

				if (!code) {
					clearTimeout(timeout);
					res.writeHead(400, { "Content-Type": "text/html" });
					res.end(`
					<!DOCTYPE html>
					<html>
						<head><title>Login Failed</title></head>
						<body style="font-family: system-ui; padding: 40px; text-align: center;">
							<h1>Login Failed</h1>
							<p>No authorization code received.</p>
							<p>You can close this window.</p>
						</body>
					</html>
				`);
					server?.close();
					reject(new Error("No authorization code received"));
					return;
				}

				if (state !== expectedState) {
					clearTimeout(timeout);
					res.writeHead(400, { "Content-Type": "text/html" });
					res.end(`
					<!DOCTYPE html>
					<html>
						<head><title>Login Failed</title></head>
						<body style="font-family: system-ui; padding: 40px; text-align: center;">
							<h1>Login Failed</h1>
							<p>State mismatch - possible CSRF attack.</p>
							<p>You can close this window.</p>
						</body>
					</html>
				`);
					server?.close();
					reject(new Error("State mismatch - possible CSRF attack"));
					return;
				}

				try {
					const redirectUri = `http://${CALLBACK_HOST}:${String(CALLBACK_PORT)}/callback`;
					const tokenResponse = await exchangeCodeForToken(
						apiUrl,
						code,
						redirectUri,
					);

					clearTimeout(timeout);
					res.writeHead(200, { "Content-Type": "text/html" });
					res.end(`
					<!DOCTYPE html>
					<html>
						<head><title>Login Successful</title></head>
						<body style="font-family: system-ui; padding: 40px; text-align: center;">
							<h1>Login Successful!</h1>
							<p>You have been authenticated with Ploy.</p>
							<p>You can close this window and return to your terminal.</p>
						</body>
					</html>
				`);
					server?.close();
					resolve(tokenResponse);
				} catch (err) {
					clearTimeout(timeout);
					res.writeHead(500, { "Content-Type": "text/html" });
					res.end(`
					<!DOCTYPE html>
					<html>
						<head><title>Login Failed</title></head>
						<body style="font-family: system-ui; padding: 40px; text-align: center;">
							<h1>Login Failed</h1>
							<p>Failed to exchange authorization code for token.</p>
							<p>${err instanceof Error ? err.message : "Unknown error"}</p>
							<p>You can close this window.</p>
						</body>
					</html>
				`);
					server?.close();
					reject(err instanceof Error ? err : new Error(String(err)));
				}
			})();
		});

		server.on("error", (err: NodeJS.ErrnoException) => {
			clearTimeout(timeout);
			if (err.code === "EADDRINUSE") {
				const portError = new Error(
					`Port ${String(CALLBACK_PORT)} is already in use. Please close any other process using this port and try again.`,
				);
				reject(portError);
				rejectListening(portError);
			} else {
				const serverError = new Error(
					`Failed to start callback server: ${err.message}`,
				);
				reject(serverError);
				rejectListening(serverError);
			}
		});

		server.listen(CALLBACK_PORT, CALLBACK_HOST, () => {
			resolveListening();
		});
	});

	return { tokenPromise, waitForListening };
}

export async function loginCommand(
	options: LoginCommandOptions = {},
): Promise<void> {
	const apiUrl: string = options.apiUrl ?? (await getApiUrl());
	const state = generateState();
	const redirectUri = `http://${CALLBACK_HOST}:${String(CALLBACK_PORT)}/callback`;

	console.log("Starting login flow...");
	console.log("");

	// Build authorization URL
	const authUrl = new URL(`${apiUrl}/oauth/authorize`);
	authUrl.searchParams.set("response_type", "code");
	authUrl.searchParams.set("client_id", OAUTH_CLIENT_ID);
	authUrl.searchParams.set("redirect_uri", redirectUri);
	authUrl.searchParams.set("state", state);
	authUrl.searchParams.set("scope", "openid profile email");

	// Start the callback server first
	const { tokenPromise, waitForListening } = createCallbackServer(
		state,
		apiUrl,
	);

	// Wait for server to be ready before opening browser
	try {
		await waitForListening;
	} catch (error) {
		console.error(
			`Error: ${error instanceof Error ? error.message : "Failed to start server"}`,
		);
		process.exit(1);
	}

	console.log("Opening browser for authentication...");
	openBrowser(authUrl.toString());

	console.log("");
	console.log("Waiting for authentication...");
	console.log("(Press Ctrl+C to cancel)");
	console.log("");

	try {
		const tokenResponse = await tokenPromise;

		// Store the token

		await setAuthToken(tokenResponse.access_token, tokenResponse.expires_in);

		console.log("Login successful!");
		console.log("");

		console.log(`Credentials saved to: ${getConfigFile()}`);
		console.log("");
		console.log("You can now use 'ploy api' commands.");

		process.exit(0);
	} catch (error) {
		console.error("");
		console.error(
			`Login failed: ${error instanceof Error ? error.message : "Unknown error"}`,
		);
		process.exit(1);
	}
}
