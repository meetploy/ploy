// eslint-disable-next-line import/order
import "dotenv/config";

import { passkey } from "@better-auth/passkey";
import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { APIError, createAuthMiddleware, getOAuthState } from "better-auth/api";
import { Redis } from "ioredis";

import {
	checkSignupAllowed,
	hasPendingOrganizationInvitation,
} from "@/auth/signup-guard.js";
import { authSecret } from "@/lib/secrets.js";
import { hasAdminFullAccess } from "@/middleware/admin.js";
import {
	endSessionsAfterPasswordReset,
	isSessionActive,
} from "@/services/password-reset.js";
import { ensureDefaultOrganization } from "@/utils/default-organization.js";
import { sendPasswordReset, sendVerificationEmail } from "@/utils/email.js";
import { acceptOrganizationInvitation } from "@/utils/org-invitation.js";

import { db, eq, InvitationStatus, tables } from "@meetploy/db";
import { logger } from "@meetploy/logger";
import {
	clientIpRateLimitKey,
	getClientIp,
	getTrustedClientIpHeader,
} from "@meetploy/shared";

import type { SignupBlock } from "@/auth/signup-guard.js";

const apiUrl = process.env.API_URL ?? "http://localhost:4002";
const cookieDomain = process.env.COOKIE_DOMAIN ?? "localhost";
const uiUrl = process.env.UI_URL ?? "http://localhost:3002";
const originUrls =
	process.env.ORIGIN_URLS ?? "http://localhost:3002,http://localhost:4002";
const isHosted = process.env.HOSTED === "true";

/**
 * Whether verifying this address would grant access beyond a fresh account:
 * instance admin, or membership through a pending organization invitation.
 */
async function emailCarriesPrivileges(email: string): Promise<boolean> {
	if (hasAdminFullAccess({ email, emailVerified: true })) {
		return true;
	}

	return await hasPendingOrganizationInvitation(email);
}

/** JSON refusal the sign-up page shows through `result.error.message`. */
export function signupBlockResponse(block: SignupBlock): Response {
	return new Response(
		JSON.stringify({
			error: block.error,
			code: block.reason,
			message: block.message,
		}),
		{
			status: block.status,
			headers: { "Content-Type": "application/json" },
		},
	);
}

export const redisClient = new Redis({
	host: process.env.REDIS_HOST ?? "localhost",
	port: Number(process.env.REDIS_PORT) || 6380,
	password: process.env.REDIS_PASSWORD,
});

redisClient.on("error", (err: unknown) => {
	logger.error(
		"Redis Client Error for auth",
		err instanceof Error ? err : new Error(String(err)),
	);
});

export interface RateLimitConfig {
	keyPrefix: string;
	windowSizeMs: number;
	maxRequests: number;
}

export interface RateLimitResult {
	allowed: boolean;
	resetTime: number;
	remaining: number;
}

/**
 * Check and record signup attempt with exponential backoff
 * This applies to ALL signup attempts regardless of success/failure
 */
export async function checkAndRecordSignupAttempt(
	ipAddress: string,
): Promise<RateLimitResult> {
	const key = `signup_rate_limit:${ipAddress}`;
	const attemptsKey = `signup_rate_limit_attempts:${ipAddress}`;
	const now = Date.now();

	try {
		const pipeline = redisClient.pipeline();
		pipeline.get(key);
		pipeline.get(attemptsKey);
		const results = await pipeline.exec();

		if (!results) {
			throw new Error("Redis pipeline execution failed");
		}

		const lastAttemptTime = results[0][1] as string | null;
		const attemptCount = parseInt((results[1][1] as string) ?? "0", 10);

		// Check if we're currently in a rate limit period
		if (lastAttemptTime && attemptCount > 0) {
			const lastTime = parseInt(lastAttemptTime, 10);
			const delayMs = Math.min(
				60 * 1000 * Math.pow(2, attemptCount - 1), // Start at 1 minute, double each time
				24 * 60 * 60 * 1000, // Cap at 24 hours
			);
			const resetTime = lastTime + delayMs;

			if (now < resetTime) {
				return {
					allowed: false,
					resetTime,
					remaining: 0,
				};
			}
		}

		// Allow the request and record the attempt
		const newAttemptCount = attemptCount + 1;
		const nextDelayMs = Math.min(
			60 * 1000 * Math.pow(2, newAttemptCount - 1), // Next delay
			24 * 60 * 60 * 1000, // Cap at 24 hours
		);
		const nextResetTime = now + nextDelayMs;

		// Update Redis with new attempt
		const updatePipeline = redisClient.pipeline();
		updatePipeline.set(key, now.toString());
		updatePipeline.set(attemptsKey, newAttemptCount.toString());
		updatePipeline.expire(key, Math.ceil((24 * 60 * 60 * 1000) / 1000)); // 24 hours
		updatePipeline.expire(attemptsKey, Math.ceil((24 * 60 * 60 * 1000) / 1000));
		await updatePipeline.exec();

		logger.debug("Signup attempt recorded", {
			ipAddress,
			attemptCount: newAttemptCount,
			nextDelayMs,
			nextResetTime,
		});

		return {
			allowed: true,
			resetTime: nextResetTime,
			remaining: 0,
		};
	} catch (error) {
		logger.error(
			"Signup attempt check failed",
			error instanceof Error ? error : new Error(String(error)),
		);

		// Fail open - allow the request if Redis is down
		return {
			allowed: true,
			resetTime: now,
			remaining: 0,
		};
	}
}

/**
 * Sign-ups allowed per email domain and window. Bots spread sign-ups over
 * many IPs but tend to reuse one domain; their verification emails bounce and
 * get the platform's own Ploy Email sending paused.
 */
export const SIGNUP_DOMAIN_LIMIT = 10;
export const SIGNUP_DOMAIN_WINDOW_MS = 60 * 60 * 1000;

export function signupEmailDomain(email: unknown): string | null {
	if (typeof email !== "string") {
		return null;
	}
	const at = email.lastIndexOf("@");
	const domain = email
		.slice(at + 1)
		.trim()
		.toLowerCase();
	return at > 0 && domain ? domain : null;
}

/** Counts a sign-up attempt for the email domain in a fixed window. */
export async function checkAndRecordSignupDomain(
	domain: string,
): Promise<RateLimitResult> {
	const key = `signup_domain_rate_limit:${domain}`;
	const now = Date.now();

	try {
		const results = await redisClient
			.multi()
			.incr(key)
			.pexpire(key, SIGNUP_DOMAIN_WINDOW_MS, "NX")
			.pttl(key)
			.exec();
		if (!results) {
			throw new Error("Redis transaction execution failed");
		}

		const count = Number(results[0][1]);
		const ttl = Number(results[2][1]);
		const resetTime = now + (ttl > 0 ? ttl : SIGNUP_DOMAIN_WINDOW_MS);

		return {
			allowed: count <= SIGNUP_DOMAIN_LIMIT,
			resetTime,
			remaining: Math.max(0, SIGNUP_DOMAIN_LIMIT - count),
		};
	} catch (error) {
		logger.error(
			"Signup domain check failed",
			error instanceof Error ? error : new Error(String(error)),
		);

		// Fail open - allow the request if Redis is down
		return { allowed: true, resetTime: now, remaining: 0 };
	}
}

function tooManySignupsResponse(reason: string, resetTime: number): Response {
	const retryAfterSeconds = Math.max(
		1,
		Math.ceil((resetTime - Date.now()) / 1000),
	);

	const minutes = Math.ceil(retryAfterSeconds / 60);
	const hours = Math.floor(minutes / 60);
	const displayMinutes = minutes % 60;
	const timeMessage =
		hours > 0 ? `${hours}h ${displayMinutes}m` : `${minutes}m`;

	return new Response(
		JSON.stringify({
			error: "too_many_requests",
			message: `${reason} Please try again in ${timeMessage}.`,
			retryAfter: retryAfterSeconds,
		}),
		{
			status: 429,
			headers: {
				"Content-Type": "application/json",
				"Retry-After": retryAfterSeconds.toString(),
			},
		},
	);
}

export interface ExponentialRateLimitConfig {
	keyPrefix: string;
	baseDelayMs: number;
	maxDelayMs: number;
}

/**
 * Exponential backoff rate limiting function using Redis
 * Each failed attempt increases the delay exponentially
 */
export async function checkExponentialRateLimit(
	identifier: string,
	config: ExponentialRateLimitConfig,
): Promise<RateLimitResult> {
	const key = `${config.keyPrefix}:${identifier}`;
	const attemptsKey = `${config.keyPrefix}_attempts:${identifier}`;
	const now = Date.now();

	try {
		// Get the last attempt time and attempt count
		const pipeline = redisClient.pipeline();
		pipeline.get(key);
		pipeline.get(attemptsKey);
		const results = await pipeline.exec();

		if (!results) {
			throw new Error("Redis pipeline execution failed");
		}

		const lastAttemptTime = results[0][1] as string | null;
		const attemptCount = parseInt((results[1][1] as string) ?? "0", 10);

		if (lastAttemptTime) {
			const lastTime = parseInt(lastAttemptTime, 10);
			const delayMs = Math.min(
				config.baseDelayMs * Math.pow(2, attemptCount - 1),
				config.maxDelayMs,
			);
			const resetTime = lastTime + delayMs;

			if (now < resetTime) {
				// Still rate limited
				logger.debug("Exponential rate limit check", {
					identifier,
					attemptCount,
					delayMs,
					allowed: false,
					resetTime,
					remaining: 0,
				});

				return {
					allowed: false,
					resetTime,
					remaining: 0,
				};
			}
		}

		// Allow the request and record the attempt
		const newAttemptCount = attemptCount + 1;
		const nextDelayMs = Math.min(
			config.baseDelayMs * Math.pow(2, newAttemptCount - 1),
			config.maxDelayMs,
		);
		const nextResetTime = now + nextDelayMs;

		// Update Redis with new attempt
		const updatePipeline = redisClient.pipeline();
		updatePipeline.set(key, now.toString());
		updatePipeline.set(attemptsKey, newAttemptCount.toString());
		updatePipeline.expire(key, Math.ceil(config.maxDelayMs / 1000));
		updatePipeline.expire(attemptsKey, Math.ceil(config.maxDelayMs / 1000));
		await updatePipeline.exec();

		logger.debug("Exponential rate limit check", {
			identifier,
			attemptCount: newAttemptCount,
			nextDelayMs,
			allowed: true,
			nextResetTime,
			remaining: 0,
		});

		return {
			allowed: true,
			resetTime: nextResetTime,
			remaining: 0,
		};
	} catch (error) {
		logger.error(
			"Exponential rate limit check failed",
			error instanceof Error ? error : new Error(String(error)),
		);

		// Fail open - allow the request if Redis is down
		return {
			allowed: true,
			resetTime: now + config.baseDelayMs,
			remaining: 0,
		};
	}
}

/**
 * Reset exponential backoff for successful operations
 */
export async function resetExponentialRateLimit(
	identifier: string,
	config: ExponentialRateLimitConfig,
): Promise<void> {
	const key = `${config.keyPrefix}:${identifier}`;
	const attemptsKey = `${config.keyPrefix}_attempts:${identifier}`;

	try {
		const pipeline = redisClient.pipeline();
		pipeline.del(key);
		pipeline.del(attemptsKey);
		await pipeline.exec();

		logger.debug("Exponential rate limit reset", {
			identifier,
		});
	} catch (error) {
		logger.error(
			"Failed to reset exponential rate limit",
			error instanceof Error ? error : new Error(String(error)),
		);
	}
}

/**
 * Generic rate limiting function using sliding window with Redis
 * (kept for backward compatibility if needed elsewhere)
 */
export async function checkRateLimit(
	identifier: string,
	config: RateLimitConfig,
): Promise<RateLimitResult> {
	const key = `${config.keyPrefix}:${identifier}`;
	const now = Date.now();
	const windowStart = now - config.windowSizeMs;

	try {
		// First, clean up expired entries and count current requests
		const cleanupPipeline = redisClient.pipeline();
		cleanupPipeline.zremrangebyscore(key, 0, windowStart);
		cleanupPipeline.zcard(key);

		const cleanupResults = await cleanupPipeline.exec();

		if (!cleanupResults) {
			throw new Error("Redis pipeline execution failed");
		}

		// Get the count after removing expired entries
		const currentCount = (cleanupResults[1][1] as number) ?? 0;
		const allowed = currentCount < config.maxRequests;
		const remaining = Math.max(
			0,
			config.maxRequests - currentCount - (allowed ? 1 : 0),
		);
		const resetTime = now + config.windowSizeMs;

		// Only add the request if it's allowed
		if (allowed) {
			const addPipeline = redisClient.pipeline();
			addPipeline.zadd(key, now, now);
			addPipeline.expire(key, Math.ceil(config.windowSizeMs / 1000));
			await addPipeline.exec();
		}

		logger.debug("Rate limit check", {
			identifier,
			currentCount,
			maxRequests: config.maxRequests,
			allowed,
			remaining,
			resetTime,
		});

		return {
			allowed,
			resetTime,
			remaining,
		};
	} catch (error) {
		logger.error(
			"Rate limit check failed",
			error instanceof Error ? error : new Error(String(error)),
		);

		// Fail open - allow the request if Redis is down
		return {
			allowed: true,
			resetTime: now + config.windowSizeMs,
			remaining: config.maxRequests - 1,
		};
	}
}

async function createBrevoContact(email: string, name?: string): Promise<void> {
	const brevoApiKey = process.env.BREVO_API_KEY;

	if (!brevoApiKey) {
		logger.debug("BREVO_API_KEY not configured, skipping contact creation");
		return;
	}

	try {
		const response = await fetch("https://api.brevo.com/v3/contacts", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				"api-key": brevoApiKey,
			},
			body: JSON.stringify({
				email,
				updateEnabled: true,
				...(process.env.BREVO_LIST_IDS && {
					listIds: process.env.BREVO_LIST_IDS.split(",").map(Number),
				}),
				...(name && {
					attributes: {
						FIRSTNAME: name.split(" ")[0] ?? undefined,
						LASTNAME: name.split(" ")[1] ?? undefined,
					},
				}),
			}),
		});

		if (!response.ok) {
			const error = await response.text();
			throw new Error(`Brevo API error: ${String(response.status)} - ${error}`);
		}

		logger.info("Successfully created Brevo contact", { email });
	} catch (error) {
		logger.error(
			"Failed to create Brevo contact",
			error instanceof Error ? error : new Error(String(error)),
		);
	}
}

// Ensure baseURL doesn't have trailing slash for OAuth compatibility
const normalizedApiUrl = (apiUrl ?? "http://localhost:4002").replace(/\/$/, "");

export const VERIFICATION_EMAIL_UNAVAILABLE_MESSAGE =
	"We can't send the verification email right now. Please try again later.";

function isSignUpRequest(request: Request | undefined): boolean {
	if (!request) {
		return false;
	}
	try {
		return new URL(request.url).pathname.endsWith("/sign-up/email");
	} catch {
		return false;
	}
}

/**
 * Sends the verification email through Ploy Email. When sending is refused
 * (e.g. paused for bounces), sign-up still succeeds and the user can resend
 * from the dashboard; an explicit resend gets a 503 with a clear message.
 */
export async function sendAccountVerificationEmail(
	{ user, token }: { user: { id: string; email: string }; token: string },
	request?: Request,
): Promise<void> {
	const url = `${normalizedApiUrl}/auth/verify-email?token=${token}&callbackURL=${encodeURIComponent(`${uiUrl}/dashboard?emailVerified=true`)}`;
	const result = await sendVerificationEmail({
		email: user.email,
		url,
	});
	if (result === "unconfigured") {
		const isDev = process.env.NODE_ENV === "development";
		const maskedUrl = isDev
			? url
			: url.replace(
					/token=[^&]+/,
					`token=${token.slice(0, 4)}...${token.slice(-4)}`,
				);

		logger.info("Email verification link generated", {
			...(isDev ? { url } : { maskedUrl }),
			userId: user.id,
		});
		return;
	}
	if (result === "failed") {
		if (isSignUpRequest(request)) {
			logger.warn("Verification email not sent on signup", {
				userId: user.id,
			});
			return;
		}
		throw new APIError("SERVICE_UNAVAILABLE", {
			message: VERIFICATION_EMAIL_UNAVAILABLE_MESSAGE,
		});
	}
}

// Base auth configuration (previously from @meetploy/auth)
const trustedClientIpHeader = getTrustedClientIpHeader(process.env);

const authConfig = {
	advanced: {
		// Sessions and better-auth's own rate limits record this address. Its
		// default reads the first X-Forwarded-For entry, which clients control.
		...(trustedClientIpHeader
			? { ipAddress: { ipAddressHeaders: [trustedClientIpHeader] } }
			: {}),
		crossSubDomainCookies: {
			enabled: true,
			domain: cookieDomain,
		},
		defaultCookieAttributes: {
			domain: cookieDomain,
		},
	},
	session: {
		expiresIn: 60 * 60 * 24 * 30, // 30 days
		updateAge: 60 * 60 * 24, // 1 day (every 1 day the session expiration is updated)
	},
	basePath: "/auth",
	trustedOrigins: [
		...originUrls.split(","),
		process.env.ADMIN_URL ?? "http://localhost:3006",
	],
	plugins: [
		passkey({
			rpID: process.env.PASSKEY_RP_ID ?? "localhost",
			rpName: process.env.PASSKEY_RP_NAME ?? "Ploy",
			origin: uiUrl,
		}),
	],
	socialProviders: {
		github: {
			clientId: process.env.GITHUB_CLIENT_ID ?? "",
			clientSecret: process.env.GITHUB_CLIENT_SECRET ?? "",
			scope: ["repo", "user:email", "read:user"],
			redirectURI: `${normalizedApiUrl}/auth/callback/github`,
		},
	},
	account: {
		accountLinking: {
			// The dashboard connects GitHub through linkSocial, which needs a
			// signed-in session, so the GitHub address may differ from the
			// account's own. Linking never changes the account's email.
			allowDifferentEmails: true,
		},
	},
	emailAndPassword: {
		enabled: true,
		sendResetPassword: async ({
			user,
			token,
		}: {
			user: { email: string };
			token: string;
		}) => {
			await sendPasswordReset({ email: user.email, token });
		},
		revokeSessionsOnPasswordReset: true,
		onPasswordReset: async ({ user }: { user: { id: string } }) => {
			await endSessionsAfterPasswordReset(user.id);
		},
	},
	baseURL: normalizedApiUrl,
};

export const apiAuth = betterAuth({
	// Inherit all config from base auth
	...authConfig,

	// Add API-specific configurations
	secret: authSecret,
	database: drizzleAdapter(db, {
		provider: "pg",
		schema: {
			user: tables.user,
			session: tables.session,
			account: tables.account,
			verification: tables.verification,
			passkey: tables.passkey,
		},
	}),
	databaseHooks: {
		account: {
			create: {
				// A provider stays linked only while the session that started the
				// link is active.
				after: async (account, ctx) => {
					if (ctx?.path !== "/callback/:id" || !(await getOAuthState())?.link) {
						return;
					}
					const token = await ctx.getSignedCookie(
						ctx.context.authCookies.sessionToken.name,
						ctx.context.secret,
					);
					if (!token || !(await isSessionActive(token, account.userId))) {
						await db
							.delete(tables.account)
							.where(eq(tables.account.id, account.id));
					}
				},
			},
		},
		user: {
			create: {
				before: async (user) => ({
					data: { ...user, email: user.email.trim().toLowerCase() },
				}),
			},
			update: {
				before: async (user) => ({
					data: {
						...user,
						...(user.email !== undefined
							? { email: user.email.trim().toLowerCase() }
							: {}),
					},
				}),
			},
		},
	},
	emailVerification: isHosted
		? {
				sendOnSignUp: true,
				autoSignInAfterVerification: true,
				afterEmailVerification: async (user) => {
					// Add verified email to Brevo CRM
					await createBrevoContact(user.email, user.name ?? undefined);
				},
				sendVerificationEmail: async (data, request) => {
					await sendAccountVerificationEmail(data, request);
				},
			}
		: {
				sendOnSignUp: false,
				autoSignInAfterVerification: false,
			},
	hooks: {
		before: createAuthMiddleware(async (ctx) => {
			if (ctx.path.startsWith("/sign-up/email")) {
				const ipAddress =
					(ctx.headers && getClientIp(ctx.headers, process.env)) ?? "unknown";

				// Check and record signup attempt with exponential backoff, keyed
				// on the client's bucket (IPv6 by /64, so rotating addresses within
				// one assignment does not reset the backoff).
				const rateLimitResult = await checkAndRecordSignupAttempt(
					clientIpRateLimitKey(ipAddress) ?? "unknown",
				);

				if (!rateLimitResult.allowed) {
					logger.warn("Signup rate limit exceeded", {
						ip: ipAddress,
						resetTime: new Date(rateLimitResult.resetTime),
					});

					return tooManySignupsResponse(
						"Too many signup attempts.",
						rateLimitResult.resetTime,
					);
				}

				const email = (ctx.body as { email?: unknown } | undefined)?.email;
				// Refused addresses never count toward their domain's limit.
				if (isHosted) {
					const block = await checkSignupAllowed({
						email: typeof email === "string" ? email : undefined,
						ip: ipAddress,
					});
					if (block) {
						return signupBlockResponse(block);
					}
				}

				const domain = signupEmailDomain(email);
				if (domain) {
					const domainResult = await checkAndRecordSignupDomain(domain);
					if (
						!domainResult.allowed &&
						!(
							typeof email === "string" &&
							(await hasPendingOrganizationInvitation(email))
						)
					) {
						logger.warn("Signup domain rate limit exceeded", {
							domain,
							ip: ipAddress,
							resetTime: new Date(domainResult.resetTime),
						});

						return tooManySignupsResponse(
							"Too many signups with this email domain.",
							domainResult.resetTime,
						);
					}
				}
			}
			// eslint-disable-next-line no-useless-return
			return;
		}),
		after: createAuthMiddleware(async (ctx) => {
			const newSession = ctx.context.newSession;

			// If we have a new session with a user
			if (newSession?.user) {
				const userId = newSession.user.id;

				// A sign-in stands if its password is current once the session exists.
				if (ctx.path === "/sign-in/email") {
					const { password } = ctx.body as { password: string };
					const credential = await db.query.account.findFirst({
						where: { userId, providerId: "credential" },
						columns: { password: true },
					});
					if (
						!credential?.password ||
						!(await ctx.context.password.verify({
							hash: credential.password,
							password,
						}))
					) {
						await ctx.context.internalAdapter.deleteSession(
							newSession.session.token,
						);
						throw new APIError("UNAUTHORIZED", {
							code: "INVALID_EMAIL_OR_PASSWORD",
							message: "Invalid email or password",
						});
					}
				}

				// Check for org invitation token first
				const cookieHeader = ctx.headers?.get("cookie");
				const orgInvitationToken = cookieHeader
					?.split(";")
					.map((c) => c.trim())
					.find((c) => c.startsWith("ploy_org_invitation="))
					?.split("=")[1];

				if (orgInvitationToken) {
					const orgInvitation = await db.query.organizationInvitation.findFirst(
						{
							where: {
								token: orgInvitationToken,
								status: InvitationStatus.PENDING,
							},
						},
					);

					if (orgInvitation && orgInvitation.expiresAt > new Date()) {
						// Check if user is already a member
						const existingMember = await db.query.userOrganization.findFirst({
							where: {
								userId,
								organizationId: orgInvitation.organizationId,
							},
						});

						if (!existingMember) {
							// The token only proves control of the invited inbox, so a
							// self-hosted install may verify the account's email only when
							// it is the invited address. Otherwise anyone holding an invite
							// could sign up as an unregistered ADMIN_FULL_ACCESS_EMAILS
							// address and have it verified, granting instance admin.
							await acceptOrganizationInvitation(orgInvitation, userId, {
								verifyEmail:
									!isHosted &&
									newSession.user.email.trim().toLowerCase() ===
										orgInvitation.email.trim().toLowerCase(),
							});

							logger.info("Organization invitation accepted via signup", {
								userId,
								invitationId: orgInvitation.id,
								organizationId: orgInvitation.organizationId,
							});
						}
						return;
					}
				}

				const existingOrgs = await db.query.userOrganization.findFirst({
					where: { userId },
					columns: { id: true },
				});
				if (existingOrgs) {
					return;
				}

				// Self-hosted installs often have no mailer, so the first sign-in
				// verifies the email. Signing up does not prove the signer controls
				// that inbox, so an address that would gain access by being verified
				// (an instance admin, or one with pending organization invitations)
				// stays unverified until it is proven another way.
				if (!isHosted && !newSession.user.emailVerified) {
					if (await emailCarriesPrivileges(newSession.user.email)) {
						logger.warn("Not auto-verifying a privileged email on signup", {
							userId,
						});
					} else {
						await db
							.update(tables.user)
							.set({ emailVerified: true })
							.where(eq(tables.user.id, userId));
					}
				}

				await ensureDefaultOrganization(userId);
			}
		}),
	},
});

export interface Variables {
	user: typeof apiAuth.$Infer.Session.user | null;
	session: typeof apiAuth.$Infer.Session.session | null;
}
