import { randomBytes, pbkdf2Sync, createHmac, timingSafeEqual } from "crypto";

import { deleteCookie, getCookie, setCookie } from "hono/cookie";

import type Database from "better-sqlite3";
import type { Context } from "hono";

// Types
interface AuthUser {
	id: string;
	email: string;
	email_verified: number;
	password_hash: string;
	created_at: string;
	updated_at: string;
	metadata: string | null;
}

interface RefreshToken {
	id: string;
	user_id: string;
	token_hash: string;
	expires_at: string;
	created_at: string;
	revoked: number;
}

// Utility functions
function generateId(): string {
	return randomBytes(16).toString("hex");
}

function hashPassword(password: string): string {
	const salt = randomBytes(32).toString("hex");
	const hash = pbkdf2Sync(password, salt, 100000, 64, "sha512").toString("hex");
	return `${salt}:${hash}`;
}

function verifyPassword(password: string, storedHash: string): boolean {
	const [salt, hash] = storedHash.split(":");
	const derivedHash = pbkdf2Sync(password, salt, 100000, 64, "sha512").toString(
		"hex",
	);
	return timingSafeEqual(
		Buffer.from(hash, "hex"),
		Buffer.from(derivedHash, "hex"),
	);
}

function hashToken(token: string): string {
	return createHmac("sha256", "emulator-secret").update(token).digest("hex");
}

// JWT functions (simple implementation for dev)
const JWT_SECRET = "ploy-emulator-dev-secret";
const ACCESS_TOKEN_EXPIRY = 60 * 60; // 1 hour
const REFRESH_TOKEN_EXPIRY = 30 * 24 * 60 * 60; // 30 days

function base64UrlEncode(str: string): string {
	return Buffer.from(str)
		.toString("base64")
		.replace(/\+/g, "-")
		.replace(/\//g, "_")
		.replace(/=/g, "");
}

function base64UrlDecode(str: string): string {
	let base64 = str.replace(/-/g, "+").replace(/_/g, "/");
	while (base64.length % 4) {
		base64 += "=";
	}
	return Buffer.from(base64, "base64").toString();
}

interface JWTPayload {
	sub: string;
	email: string;
	iat: number;
	exp: number;
	type: "access" | "refresh";
	jti?: string;
}

function createJWT(payload: JWTPayload): string {
	const header = { alg: "HS256", typ: "JWT" };
	const headerB64 = base64UrlEncode(JSON.stringify(header));
	const payloadB64 = base64UrlEncode(JSON.stringify(payload));
	const signature = createHmac("sha256", JWT_SECRET)
		.update(`${headerB64}.${payloadB64}`)
		.digest("base64")
		.replace(/\+/g, "-")
		.replace(/\//g, "_")
		.replace(/=/g, "");
	return `${headerB64}.${payloadB64}.${signature}`;
}

function verifyJWT(token: string): JWTPayload | null {
	try {
		const parts = token.split(".");
		if (parts.length !== 3) {
			return null;
		}

		const [headerB64, payloadB64, signature] = parts;
		const expectedSig = createHmac("sha256", JWT_SECRET)
			.update(`${headerB64}.${payloadB64}`)
			.digest("base64")
			.replace(/\+/g, "-")
			.replace(/\//g, "_")
			.replace(/=/g, "");

		if (signature !== expectedSig) {
			return null;
		}

		const payload = JSON.parse(base64UrlDecode(payloadB64)) as JWTPayload;
		if (payload.exp < Math.floor(Date.now() / 1000)) {
			return null;
		}

		return payload;
	} catch {
		return null;
	}
}

function createAccessToken(userId: string, email: string): string {
	const now = Math.floor(Date.now() / 1000);
	return createJWT({
		sub: userId,
		email,
		iat: now,
		exp: now + ACCESS_TOKEN_EXPIRY,
		type: "access",
	});
}

function createRefreshToken(
	userId: string,
	email: string,
): { token: string; tokenId: string; expiresAt: Date } {
	const now = Math.floor(Date.now() / 1000);
	const tokenId = generateId();
	const token = createJWT({
		sub: userId,
		email,
		iat: now,
		exp: now + REFRESH_TOKEN_EXPIRY,
		type: "refresh",
		jti: tokenId,
	});
	return {
		token,
		tokenId,
		expiresAt: new Date((now + REFRESH_TOKEN_EXPIRY) * 1000),
	};
}

// Validation functions
function validateEmail(email: string): string | null {
	const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
	if (!emailRegex.test(email)) {
		return "Invalid email format";
	}
	return null;
}

function validatePassword(password: string): string | null {
	if (password.length < 8) {
		return "Password must be at least 8 characters";
	}
	return null;
}

// Cookie helper functions
function setAuthCookies(
	c: Context,
	accessToken: string,
	refreshToken: string,
): void {
	setCookie(c, "ploy_access_token", accessToken, {
		httpOnly: true,
		secure: false, // Dev environment
		sameSite: "Lax",
		path: "/",
		maxAge: ACCESS_TOKEN_EXPIRY,
	});

	setCookie(c, "ploy_refresh_token", refreshToken, {
		httpOnly: true,
		secure: false, // Dev environment
		sameSite: "Lax",
		path: "/",
		maxAge: REFRESH_TOKEN_EXPIRY,
	});
}

function clearAuthCookies(c: Context): void {
	deleteCookie(c, "ploy_access_token", { path: "/" });
	deleteCookie(c, "ploy_refresh_token", { path: "/" });
}

// Auth handlers
export function createAuthHandlers(db: Database.Database) {
	// Signup handler
	const signupHandler = async (c: Context) => {
		try {
			const body = (await c.req.json()) as {
				email: string;
				password: string;
				metadata?: Record<string, unknown>;
			};
			const { email, password, metadata } = body;

			// Validate email
			const emailError = validateEmail(email);
			if (emailError) {
				return c.json({ error: emailError }, 400);
			}

			// Validate password
			const passwordError = validatePassword(password);
			if (passwordError) {
				return c.json({ error: passwordError }, 400);
			}

			// Check if user exists
			const existingUser = db
				.prepare("SELECT id FROM auth_users WHERE email = ?")
				.get(email.toLowerCase()) as { id: string } | undefined;

			if (existingUser) {
				return c.json({ error: "User already exists" }, 409);
			}

			// Create user
			const userId = generateId();
			const passwordHash = hashPassword(password);
			const now = new Date().toISOString();

			db.prepare(
				`INSERT INTO auth_users (id, email, password_hash, created_at, updated_at, metadata)
				 VALUES (?, ?, ?, ?, ?, ?)`,
			).run(
				userId,
				email.toLowerCase(),
				passwordHash,
				now,
				now,
				metadata ? JSON.stringify(metadata) : null,
			);

			// Create tokens
			const accessToken = createAccessToken(userId, email.toLowerCase());
			const {
				token: refreshToken,
				tokenId,
				expiresAt,
			} = createRefreshToken(userId, email.toLowerCase());

			// Store refresh token
			const refreshTokenHash = hashToken(refreshToken);
			db.prepare(
				`INSERT INTO auth_refresh_tokens (id, user_id, token_hash, expires_at, created_at)
				 VALUES (?, ?, ?, ?, ?)`,
			).run(tokenId, userId, refreshTokenHash, expiresAt.toISOString(), now);

			// Set HttpOnly cookies
			setAuthCookies(c, accessToken, refreshToken);

			return c.json({
				user: {
					id: userId,
					email: email.toLowerCase(),
					emailVerified: false,
					createdAt: now,
					metadata: metadata ?? null,
				},
			});
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			return c.json({ error: message }, 500);
		}
	};

	// Signin handler
	const signinHandler = async (c: Context) => {
		try {
			const body = (await c.req.json()) as {
				email: string;
				password: string;
			};
			const { email, password } = body;

			// Find user
			const user = db
				.prepare("SELECT * FROM auth_users WHERE email = ?")
				.get(email.toLowerCase()) as AuthUser | undefined;

			if (!user) {
				return c.json({ error: "Invalid credentials" }, 401);
			}

			// Verify password
			if (!verifyPassword(password, user.password_hash)) {
				return c.json({ error: "Invalid credentials" }, 401);
			}

			// Create tokens
			const accessToken = createAccessToken(user.id, user.email);
			const {
				token: refreshToken,
				tokenId,
				expiresAt,
			} = createRefreshToken(user.id, user.email);

			// Store refresh token
			const refreshTokenHash = hashToken(refreshToken);
			const now = new Date().toISOString();
			db.prepare(
				`INSERT INTO auth_refresh_tokens (id, user_id, token_hash, expires_at, created_at)
				 VALUES (?, ?, ?, ?, ?)`,
			).run(tokenId, user.id, refreshTokenHash, expiresAt.toISOString(), now);

			// Parse metadata
			let metadata: Record<string, unknown> | null = null;
			if (user.metadata) {
				try {
					metadata = JSON.parse(user.metadata) as Record<string, unknown>;
				} catch {
					metadata = null;
				}
			}

			// Set HttpOnly cookies
			setAuthCookies(c, accessToken, refreshToken);

			return c.json({
				user: {
					id: user.id,
					email: user.email,
					emailVerified: user.email_verified === 1,
					createdAt: user.created_at,
					metadata,
				},
			});
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			return c.json({ error: message }, 500);
		}
	};

	// Me handler
	const meHandler = async (c: Context) => {
		try {
			// Try cookie first, then fall back to Authorization header
			const cookieToken = getCookie(c, "ploy_access_token");
			const authHeader = c.req.header("Authorization");
			let token: string | undefined;

			if (cookieToken) {
				token = cookieToken;
			} else if (authHeader && authHeader.startsWith("Bearer ")) {
				token = authHeader.slice(7);
			}

			if (!token) {
				return c.json({ error: "Missing authentication" }, 401);
			}

			const payload = verifyJWT(token);
			if (!payload || payload.type !== "access") {
				return c.json({ error: "Invalid or expired access token" }, 401);
			}

			// Get user from database
			const user = db
				.prepare(
					"SELECT id, email, email_verified, created_at, updated_at, metadata FROM auth_users WHERE id = ?",
				)
				.get(payload.sub) as AuthUser | undefined;

			if (!user) {
				return c.json({ error: "User not found" }, 401);
			}

			// Parse metadata
			let metadata: Record<string, unknown> | null = null;
			if (user.metadata) {
				try {
					metadata = JSON.parse(user.metadata) as Record<string, unknown>;
				} catch {
					metadata = null;
				}
			}

			return c.json({
				user: {
					id: user.id,
					email: user.email,
					emailVerified: user.email_verified === 1,
					createdAt: user.created_at,
					updatedAt: user.updated_at,
					metadata,
				},
			});
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			return c.json({ error: message }, 500);
		}
	};

	// Refresh handler
	const refreshHandler = async (c: Context) => {
		try {
			let body: { refreshToken?: string } = {};
			try {
				body = (await c.req.json()) as { refreshToken?: string };
			} catch {
				// Body may be empty when using cookies
			}

			// Try cookie first, then fall back to body
			const cookieToken = getCookie(c, "ploy_refresh_token");
			const oldRefreshToken = cookieToken || body.refreshToken;

			if (!oldRefreshToken) {
				return c.json({ error: "Missing refresh token" }, 401);
			}

			// Verify JWT
			const payload = verifyJWT(oldRefreshToken);
			if (!payload || payload.type !== "refresh") {
				return c.json({ error: "Invalid refresh token" }, 401);
			}

			// Check if token exists and is not revoked
			const tokenHash = hashToken(oldRefreshToken);
			const storedToken = db
				.prepare(
					"SELECT * FROM auth_refresh_tokens WHERE token_hash = ? AND revoked = 0",
				)
				.get(tokenHash) as RefreshToken | undefined;

			if (!storedToken) {
				return c.json({ error: "Refresh token has been revoked" }, 401);
			}

			// Check expiration in database
			if (new Date(storedToken.expires_at) < new Date()) {
				return c.json({ error: "Refresh token has expired" }, 401);
			}

			// Get user
			const user = db
				.prepare("SELECT id, email FROM auth_users WHERE id = ?")
				.get(payload.sub) as { id: string; email: string } | undefined;

			if (!user) {
				return c.json({ error: "User not found" }, 401);
			}

			// Revoke old token
			db.prepare(
				"UPDATE auth_refresh_tokens SET revoked = 1 WHERE token_hash = ?",
			).run(tokenHash);

			// Create new tokens
			const accessToken = createAccessToken(user.id, user.email);
			const {
				token: newRefreshToken,
				tokenId,
				expiresAt,
			} = createRefreshToken(user.id, user.email);

			// Store new refresh token
			const newTokenHash = hashToken(newRefreshToken);
			const now = new Date().toISOString();
			db.prepare(
				`INSERT INTO auth_refresh_tokens (id, user_id, token_hash, expires_at, created_at)
				 VALUES (?, ?, ?, ?, ?)`,
			).run(tokenId, user.id, newTokenHash, expiresAt.toISOString(), now);

			// Set HttpOnly cookies
			setAuthCookies(c, accessToken, newRefreshToken);

			return c.json({ success: true });
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			return c.json({ error: message }, 500);
		}
	};

	// Signout handler
	const signoutHandler = async (c: Context) => {
		try {
			let body: { refreshToken?: string } = {};
			try {
				body = (await c.req.json()) as { refreshToken?: string };
			} catch {
				// Body may be empty when using cookies
			}

			// Try cookie first, then fall back to body
			const cookieToken = getCookie(c, "ploy_refresh_token");
			const refreshToken = cookieToken || body.refreshToken;

			if (refreshToken) {
				// Verify JWT
				const payload = verifyJWT(refreshToken);
				if (payload && payload.type === "refresh") {
					// Revoke the token
					const tokenHash = hashToken(refreshToken);
					db.prepare(
						"UPDATE auth_refresh_tokens SET revoked = 1 WHERE token_hash = ?",
					).run(tokenHash);
				}
			}

			// Clear cookies
			clearAuthCookies(c);

			return c.json({ success: true });
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			return c.json({ error: message }, 500);
		}
	};

	return {
		signupHandler,
		signinHandler,
		meHandler,
		refreshHandler,
		signoutHandler,
	};
}
