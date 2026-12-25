import { spawn, type ChildProcess } from "node:child_process";
import { generateKeyPairSync, sign } from "node:crypto";
import { rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { join } from "node:path";

import { afterAll, beforeAll, describe, expect, test } from "vitest";

const EMULATOR_PORT = 18850;
const JWKS_PORT = 18851;
const EMULATOR_URL = `http://localhost:${EMULATOR_PORT}`;
const WEB_CLIENT = "web.apps.googleusercontent.com";
const IOS_CLIENT = "ios.apps.googleusercontent.com";
const KID = "e2e-key";

const { privateKey, publicKey } = generateKeyPairSync("rsa", {
	modulusLength: 2048,
});

function encode(value: unknown): string {
	return Buffer.from(JSON.stringify(value)).toString("base64url");
}

function googleIdToken(claims: Record<string, unknown> = {}): string {
	const now = Math.floor(Date.now() / 1000);
	const data = `${encode({ alg: "RS256", kid: KID, typ: "JWT" })}.${encode({
		iss: "https://accounts.google.com",
		aud: WEB_CLIENT,
		azp: IOS_CLIENT,
		sub: `google-${now}-${Math.random()}`,
		email: "native@gmail.com",
		email_verified: true,
		iat: now,
		exp: now + 3600,
		...claims,
	})}`;
	const signature = sign("RSA-SHA256", Buffer.from(data), privateKey);
	return `${data}.${signature.toString("base64url")}`;
}

interface Session {
	accessToken: string;
	accessExpiresAt: string;
	refreshToken: string;
	refreshExpiresAt: string;
}

async function post(path: string, body: unknown, token?: string) {
	return fetch(`${EMULATOR_URL}${path}`, {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			...(token ? { Authorization: `Bearer ${token}` } : {}),
		},
		body: JSON.stringify(body),
	});
}

async function me(token: string) {
	return fetch(`${EMULATOR_URL}/me`, {
		headers: { Authorization: `Bearer ${token}` },
	});
}

describe("auth-native emulator", () => {
	let emulatorProcess: ChildProcess | null = null;
	let jwks: Server | null = null;

	async function startJwks(): Promise<void> {
		const key = {
			...publicKey.export({ format: "jwk" }),
			kid: KID,
			alg: "RS256",
			use: "sig",
		};
		jwks = createServer((_, response) => {
			response.writeHead(200, {
				"Content-Type": "application/json",
				"Cache-Control": "max-age=3600",
			});
			response.end(JSON.stringify({ keys: [key] }));
		});
		await new Promise<void>((resolve) => {
			jwks?.listen(JWKS_PORT, resolve);
		});
	}

	async function startEmulator(): Promise<void> {
		await new Promise((resolve, reject) => {
			const projectDir = import.meta.dirname;

			rm(join(projectDir, ".ploy"), { recursive: true, force: true }).catch(
				() => {},
			);

			emulatorProcess = spawn(
				"pnpm",
				[
					"run",
					"dev:test",
					"--",
					"--port",
					String(EMULATOR_PORT),
					"--no-watch",
				],
				{
					cwd: projectDir,
					stdio: ["pipe", "pipe", "pipe"],
					env: {
						...process.env,
						PLOY_AUTH_GOOGLE_CLIENT_ID: WEB_CLIENT,
						PLOY_AUTH_GOOGLE_CLIENT_SECRET: "e2e-secret",
						PLOY_AUTH_GOOGLE_AUTHORIZED_PARTIES: IOS_CLIENT,
						PLOY_AUTH_GOOGLE_JWKS_URL: `http://localhost:${JWKS_PORT}/certs`,
						PLOY_AUTH_ACCESS_TOKEN_TTL: "300",
					},
				},
			);

			let started = false;
			let output = "";
			const onData = (data: Buffer) => {
				const text = data.toString();
				output += text;
				process.stdout.write(`[emulator] ${text}`);
				if (!started && text.includes("Emulator running")) {
					started = true;
					setTimeout(() => resolve(undefined), 500);
				}
			};
			emulatorProcess.stdout?.on("data", onData);
			emulatorProcess.stderr?.on("data", onData);

			emulatorProcess.on("error", (err) => {
				if (!started) {
					reject(err);
				}
			});

			emulatorProcess.on("exit", (code) => {
				if (!started && code !== 0) {
					console.error(`Emulator exited with code ${code}: ${output}`);
					reject(new Error(`Emulator exited with code ${code}`));
				}
			});

			setTimeout(() => {
				if (!started) {
					reject(new Error("Emulator failed to start within 30 seconds"));
				}
			}, 30000);
		});
	}

	beforeAll(async () => {
		await startJwks();
		await startEmulator();
	}, 60000);

	afterAll(async () => {
		emulatorProcess?.kill("SIGTERM");
		emulatorProcess = null;
		await new Promise<void>((resolve) => {
			if (!jwks) {
				resolve();
				return;
			}
			jwks.close(() => {
				resolve();
			});
		});
	});

	test("signs in with a Google ID token and rotates the session", async () => {
		const idToken = googleIdToken();
		const signIn = await post("/sign-in/google", { idToken });
		expect(signIn.status).toBe(200);
		const first = (await signIn.json()) as {
			user: { email: string; emailVerified: boolean };
			newUser: boolean;
			session: Session;
		};
		expect(first.newUser).toBe(true);
		expect(first.user).toMatchObject({
			email: "native@gmail.com",
			emailVerified: true,
		});
		expect(
			Date.parse(first.session.accessExpiresAt) - Date.now(),
		).toBeLessThanOrEqual(300_000);
		expect((await me(first.session.accessToken)).status).toBe(200);

		// Google's SDKs hand back a cached token, so without a nonce it may sign
		// in again.
		const cached = await post("/sign-in/google", { idToken });
		expect(cached.status).toBe(200);
		expect(((await cached.json()) as { newUser: boolean }).newUser).toBe(false);

		const refreshed = await post("/refresh", {
			refreshToken: first.session.refreshToken,
		});
		expect(refreshed.status).toBe(200);
		const { session: second } = (await refreshed.json()) as {
			session: Session;
		};
		expect(second.refreshToken).not.toBe(first.session.refreshToken);
		expect((await me(first.session.accessToken)).status).toBe(401);
		expect((await me(second.accessToken)).status).toBe(200);

		const retry = await post("/refresh", {
			refreshToken: first.session.refreshToken,
		});
		expect(((await retry.json()) as { session: Session }).session).toEqual(
			second,
		);

		await post("/sign-out", {}, second.refreshToken);
		expect((await me(second.accessToken)).status).toBe(401);
		const afterSignOut = await post("/refresh", {
			refreshToken: second.refreshToken,
		});
		expect(afterSignOut.status).toBe(401);
	});

	test("signs in only once with a token that carries a nonce", async () => {
		const idToken = googleIdToken({ nonce: "e2e-nonce" });
		const first = await post("/sign-in/google", {
			idToken,
			nonce: "e2e-nonce",
		});
		expect(first.status).toBe(200);
		const replay = await post("/sign-in/google", {
			idToken,
			nonce: "e2e-nonce",
		});
		expect(replay.status).toBe(401);
		expect(await replay.json()).toMatchObject({ code: "id_token_replayed" });
	});

	test("refuses tokens for another client", async () => {
		const response = await post("/sign-in/google", {
			idToken: googleIdToken({ azp: "attacker.apps.googleusercontent.com" }),
		});
		expect(response.status).toBe(401);
		expect(await response.json()).toMatchObject({ code: "invalid_audience" });
	});

	test("serves the hosted pages at the worker's own address", async () => {
		const page = await fetch(`${EMULATOR_URL}/_ploy/auth/sign-in`);
		expect(page.status).toBe(200);
		expect(page.headers.get("Content-Type")).toContain("text/html");
		const signup = await fetch(`${EMULATOR_URL}/_ploy/auth/signup`, {
			method: "POST",
			headers: { "Content-Type": "application/json", Origin: EMULATOR_URL },
			body: JSON.stringify({
				email: "web@example.com",
				password: "correct horse battery",
			}),
		});
		expect(signup.status).toBe(200);
	});
});
