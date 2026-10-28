// eslint-disable-next-line import/order
import "dotenv/config";

import { passkey } from "@better-auth/passkey";
import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { createAuthMiddleware } from "better-auth/api";
import { Redis } from "ioredis";
import nodemailer from "nodemailer";

import { authSecret } from "@/lib/secrets.js";
import { sendPasswordReset } from "@/utils/email.js";
import { acceptOrganizationInvitation } from "@/utils/org-invitation.js";

import {
	db,
	eq,
	InvitationStatus,
	OrganizationRole,
	tables,
} from "@meetploy/db";
import { logger } from "@meetploy/logger";

const apiUrl = process.env.API_URL ?? "http://localhost:4002";
const cookieDomain = process.env.COOKIE_DOMAIN ?? "localhost";
const uiUrl = process.env.UI_URL ?? "http://localhost:3002";
const originUrls =
	process.env.ORIGIN_URLS ?? "http://localhost:3002,http://localhost:4002";
const smtpHost = process.env.SMTP_HOST;
const smtpPort = parseInt(process.env.SMTP_PORT ?? "587", 10);
const smtpUser = process.env.SMTP_USER;
const smtpPass = process.env.SMTP_PASS;
const smtpFromEmail =
	process.env.SMTP_FROM_EMAIL ?? "contact@email.meetploy.com";
const replyToEmail = process.env.SMTP_REPLY_TO_EMAIL ?? "contact@meetploy.com";
const isHosted = process.env.HOSTED === "true";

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

// Base auth configuration (previously from @meetploy/auth)
const authConfig = {
	advanced: {
		crossSubDomainCookies: {
			enabled: true,
			domain: cookieDomain,
		},
		defaultCookieAttributes: {
			domain: cookieDomain,
		},
	},
	session: {
		cookieCache: {
			enabled: true,
			maxAge: 5 * 60,
		},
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
				sendVerificationEmail: async ({ user, token }) => {
					const url = `${normalizedApiUrl}/auth/verify-email?token=${token}&callbackURL=${encodeURIComponent(`${uiUrl}/dashboard?emailVerified=true`)}`;
					if (!smtpHost || !smtpUser || !smtpPass) {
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
						logger.error(
							"SMTP configuration is not set. Email verification will not work.",
						);
						return;
					}

					const transporter = nodemailer.createTransport({
						host: smtpHost,
						port: smtpPort,
						secure: smtpPort === 465,
						auth: {
							user: smtpUser,
							pass: smtpPass,
						},
					});

					try {
						await transporter.sendMail({
							from: smtpFromEmail,
							replyTo: replyToEmail,
							to: user.email,
							subject: "Verify your email address",
							html: `
						<h1>Welcome to Ploy!</h1>
						<p>Please click the link below to verify your email address:</p>
						<a href="${url}">Verify Email</a>
						<p>If you didn't create an account, you can safely ignore this email.</p>
						<p>Have feedback? Let us know by replying to this email – we might also have some free credits for you!</p>
					`,
						});
					} catch (error) {
						logger.error(
							"Failed to send verification email",
							error instanceof Error ? error : new Error(String(error)),
						);
						throw new Error(
							"Failed to send verification email. Please try again.",
						);
					}
				},
			}
		: {
				sendOnSignUp: false,
				autoSignInAfterVerification: false,
			},
	hooks: {
		before: createAuthMiddleware(async (ctx) => {
			// Only check invite code for email/password signups, not OAuth
			// OAuth users will be redirected to /invite page if they don't have an org
			if (ctx.path.startsWith("/sign-up/email")) {
				// Get IP address from various possible headers, prioritizing CF-Connecting-IP
				let ipAddress = ctx.headers?.get("cf-connecting-ip");
				if (!ipAddress) {
					ipAddress = ctx.headers?.get("x-forwarded-for");
					if (ipAddress) {
						// x-forwarded-for can be a comma-separated list, take the first IP
						ipAddress = ipAddress.split(",")[0]?.trim() ?? "unknown";
					} else {
						ipAddress =
							ctx.headers?.get("x-real-ip") ??
							ctx.headers?.get("x-client-ip") ??
							"unknown";
					}
				}

				// Check and record signup attempt with exponential backoff
				const rateLimitResult = await checkAndRecordSignupAttempt(ipAddress);

				if (!rateLimitResult.allowed) {
					logger.warn("Signup rate limit exceeded", {
						ip: ipAddress,
						resetTime: new Date(rateLimitResult.resetTime),
					});

					const retryAfterSeconds = Math.ceil(
						(rateLimitResult.resetTime - Date.now()) / 1000,
					);

					const minutes = Math.ceil(retryAfterSeconds / 60);
					const hours = Math.floor(minutes / 60);
					const displayMinutes = minutes % 60;

					let timeMessage = "";
					if (hours > 0) {
						timeMessage = `${hours}h ${displayMinutes}m`;
					} else {
						timeMessage = `${minutes}m`;
					}

					return new Response(
						JSON.stringify({
							error: "too_many_requests",
							message: `Too many signup attempts. Please try again in ${timeMessage}.`,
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

				// Check for org invitation token (bypasses platform invite code)
				const cookieHeader = ctx.headers?.get("cookie");
				const orgInvitationToken = cookieHeader
					?.split(";")
					.map((c) => c.trim())
					.find((c) => c.startsWith("ploy_org_invitation="))
					?.split("=")[1];

				if (orgInvitationToken) {
					// Validate org invitation token
					const orgInvitation = await db.query.organizationInvitation.findFirst(
						{
							where: {
								token: orgInvitationToken,
								status: InvitationStatus.PENDING,
							},
						},
					);

					if (orgInvitation && orgInvitation.expiresAt > new Date()) {
						logger.info(
							"Signup with org invitation token - bypassing platform invite code",
							{
								ip: ipAddress,
								invitationId: orgInvitation.id,
							},
						);
						// Valid org invitation - allow signup without platform invite code
						return;
					}
				}

				// Check for platform invite code cookie
				const inviteCode = cookieHeader
					?.split(";")
					.map((c) => c.trim())
					.find((c) => c.startsWith("ploy_invite_code="))
					?.split("=")[1];

				if (!inviteCode) {
					logger.warn("Signup attempt without invite code", {
						ip: ipAddress,
					});

					return new Response(
						JSON.stringify({
							error: "invite_code_required",
							message:
								"An invite code is required to sign up. Please enter a valid invite code.",
						}),
						{
							status: 403,
							headers: {
								"Content-Type": "application/json",
							},
						},
					);
				}

				// Validate the invite code
				const inviteCodeRecord = await db.query.inviteCode.findFirst({
					where: {
						code: inviteCode,
					},
				});

				if (!inviteCodeRecord) {
					logger.warn("Signup attempt with invalid invite code", {
						ip: ipAddress,
						code: inviteCode,
					});

					return new Response(
						JSON.stringify({
							error: "invalid_invite_code",
							message:
								"The invite code is invalid. Please check and try again.",
						}),
						{
							status: 403,
							headers: {
								"Content-Type": "application/json",
							},
						},
					);
				}

				// Check if invite code has already been used
				const usage = await db.query.inviteCodeUsage.findFirst({
					where: {
						inviteCodeId: inviteCodeRecord.id,
					},
				});

				if (usage) {
					return new Response(
						JSON.stringify({
							error: "invite_code_used",
							message: "This invite code has already been used.",
						}),
						{
							status: 403,
							headers: {
								"Content-Type": "application/json",
							},
						},
					);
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
						// User already handled via org invitation, skip platform invite code logic
						return;
					}
				}

				// Check if user already has any organizations
				const existingOrgs = await db.query.userOrganization.findFirst({
					where: {
						userId,
					},
				});

				// Only process if user has no organizations
				if (!existingOrgs) {
					// Check for platform invite code
					const inviteCode = cookieHeader
						?.split(";")
						.map((c) => c.trim())
						.find((c) => c.startsWith("ploy_invite_code="))
						?.split("=")[1];

					// Only create organization if there's a valid invite code
					if (inviteCode) {
						const inviteCodeRecord = await db.query.inviteCode.findFirst({
							where: {
								code: inviteCode,
							},
						});

						// Check if invite code exists and hasn't been used
						const usage = inviteCodeRecord
							? await db.query.inviteCodeUsage.findFirst({
									where: {
										inviteCodeId: inviteCodeRecord.id,
									},
								})
							: null;

						const isValidCode = inviteCodeRecord && !usage;

						if (isValidCode) {
							// Perform all DB operations in a single transaction for atomicity
							await db.transaction(async (tx) => {
								// For self-hosted installations, automatically verify the user's email
								if (!isHosted) {
									await tx
										.update(tables.user)
										.set({ emailVerified: true })
										.where(eq(tables.user.id, userId));

									logger.info(
										"Automatically verified email for self-hosted user",
										{
											userId,
										},
									);
								}

								// Create a default organization
								const [organization] = await tx
									.insert(tables.organization)
									.values({
										name: "Default Organization",
									})
									.returning();

								// Link user to organization
								await tx.insert(tables.userOrganization).values({
									userId,
									organizationId: organization.id,
									role: OrganizationRole.OWNER,
								});

								logger.info("Created default organization for new user", {
									userId,
									organizationId: organization.id,
								});

								// Consume the code. This only runs for a user with no
								// organization redeeming a code that has no usage row, so
								// there is nothing left to check. Gating it on
								// `ctx.context.newUser` skipped it every time: better-auth
								// leaves that field undefined here, which made every code
								// infinitely reusable.
								await tx.insert(tables.inviteCodeUsage).values({
									inviteCodeId: inviteCodeRecord.id,
									userId,
								});

								logger.info("Invite code consumed", {
									userId,
									inviteCodeId: inviteCodeRecord.id,
									code: inviteCode,
								});
							});
						} else {
							logger.info(
								"User created but no organization - invalid/missing invite code",
								{
									userId,
									hasCode: !!inviteCode,
									codeValid: isValidCode,
								},
							);
						}
					} else {
						logger.info("User created but no organization - no invite code", {
							userId,
						});
					}
				}
			}
		}),
	},
});

export interface Variables {
	user: typeof apiAuth.$Infer.Session.user | null;
	session: typeof apiAuth.$Infer.Session.session | null;
}
