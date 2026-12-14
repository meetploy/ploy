import { afterEach, beforeEach, describe, expect, test } from "vitest";

import { db, tables } from "@meetploy/db";

import {
	apiAuth,
	redisClient,
	SIGNUP_DOMAIN_LIMIT,
	signupBlockResponse,
	signupEmailDomain,
} from "./config.js";

import type { BetterAuthOptions } from "better-auth";

// Signups are limited to one per IP per minute in a Redis store shared by every
// spec, so a random address can collide; clear its record before use.
async function signupIp(subnet: number): Promise<string> {
	const ip = `192.168.${subnet}.${Math.floor(Math.random() * 255)}`;
	await redisClient.del(
		`signup_rate_limit:${ip}`,
		`signup_rate_limit_attempts:${ip}`,
	);
	return ip;
}

describe("API auth configuration", () => {
	test("should inherit basic auth configuration", () => {
		expect(apiAuth.options).toBeDefined();
		expect(apiAuth.options.emailAndPassword?.enabled).toBe(true);
		expect(apiAuth.options.basePath).toBe("/auth");
		expect(apiAuth.options.plugins).toBeDefined();
		expect(Array.isArray(apiAuth.options.plugins)).toBe(true);
	});

	test("should have server-specific features", () => {
		// The API auth should have emailVerification and hooks
		expect(apiAuth.options.emailVerification).toBeDefined();
		expect(apiAuth.options.hooks).toBeDefined();
	});

	test("should have email verification configured based on HOSTED flag", () => {
		const isHosted = process.env.HOSTED === "true";

		if (isHosted) {
			expect(apiAuth.options.emailVerification?.sendOnSignUp).toBe(true);
			expect(
				apiAuth.options.emailVerification?.autoSignInAfterVerification,
			).toBe(true);
			expect(
				apiAuth.options.emailVerification?.sendVerificationEmail,
			).toBeDefined();
			expect(
				typeof apiAuth.options.emailVerification?.sendVerificationEmail,
			).toBe("function");
		} else {
			expect(apiAuth.options.emailVerification?.sendOnSignUp).toBe(false);
			expect(
				apiAuth.options.emailVerification?.autoSignInAfterVerification,
			).toBe(false);
		}
	});

	test("should have before and after hooks configured", () => {
		expect(apiAuth.options.hooks?.before).toBeDefined();
		expect(apiAuth.options.hooks?.after).toBeDefined();
		expect(typeof apiAuth.options.hooks?.before).toBe("function");
		expect(typeof apiAuth.options.hooks?.after).toBe("function");
	});
});

describe("API auth hooks functionality", () => {
	beforeEach(async () => {
		// Clean up any existing data
		await Promise.all([
			db.delete(tables.userOrganization),
			db.delete(tables.project),
		]);

		await Promise.all([
			db.delete(tables.organization),
			db.delete(tables.user),
			db.delete(tables.account),
		]);
	});

	afterEach(async () => {
		// Clean up after tests
		await Promise.all([
			db.delete(tables.userOrganization),
			db.delete(tables.project),
		]);

		await Promise.all([
			db.delete(tables.organization),
			db.delete(tables.user),
			db.delete(tables.account),
		]);
	});

	test("canonicalizes emails for auth adapter creates and updates", async () => {
		const context = await apiAuth.$context;
		const created = await context.internalAdapter.createUser(
			{
				name: "Canonical email test",
				email: " Mixed-Case@Example.com ",
				emailVerified: false,
			},
			{ method: "email-password" },
		);
		expect(created.email).toBe("mixed-case@example.com");
		const updated = await context.internalAdapter.updateUser(created.id, {
			email: " Updated-Case@Example.com ",
		});
		expect(updated.email).toBe("updated-case@example.com");
		const options: BetterAuthOptions = apiAuth.options;
		expect(options.user?.changeEmail?.enabled).not.toBe(true);
	});

	test("should create default organization on signup", async () => {
		// Simulate a signup by directly calling the API auth handler
		const email = `test-${Date.now()}@example.com`;
		const password = "Password123!";

		// Sign up a new user
		const signUpResponse = await apiAuth.handler(
			new Request("http://localhost:4002/auth/sign-up/email", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
				},
				body: JSON.stringify({ name: "Test User", email, password }),
			}),
		);

		expect(signUpResponse.status).toBe(200);

		// Get the user from the database
		const user = await db.query.user.findFirst({
			where: {
				email: {
					eq: email,
				},
			},
		});

		expect(user).not.toBeNull();
		expect(user?.email).toBe(email);

		if (!user) {
			throw new Error("User not found");
		}

		// Check if an organization was created for the user
		const userOrganization = await db.query.userOrganization.findFirst({
			where: {
				userId: {
					eq: user.id,
				},
			},
			with: {
				organization: true,
			},
		});

		expect(userOrganization).not.toBeNull();
		expect(userOrganization?.organization?.name).toBe("Default Organization");
	});

	test("signs up without an invite code and keeps a single organization on later sign-ins", async () => {
		const email = `test-open-${Date.now()}@example.com`;
		const password = "Password123!";

		const signUpResponse = await apiAuth.handler(
			new Request("http://localhost:4002/auth/sign-up/email", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					"CF-Connecting-IP": await signupIp(20),
				},
				body: JSON.stringify({ name: "Test User", email, password }),
			}),
		);
		expect(signUpResponse.status).toBe(200);

		const signInResponse = await apiAuth.handler(
			new Request("http://localhost:4002/auth/sign-in/email", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ email, password }),
			}),
		);
		expect(signInResponse.status).toBe(200);

		const user = await db.query.user.findFirst({ where: { email } });
		const memberships = await db.query.userOrganization.findMany({
			where: { userId: user?.id },
		});
		expect(memberships).toHaveLength(1);
	});

	test("should automatically verify email for self-hosted installations", async () => {
		const isHosted = process.env.HOSTED === "true";

		// Skip this test if we're in hosted mode
		if (isHosted) {
			return;
		}

		// Sign up a new user in self-hosted mode
		const email = `test-selfhosted-${Date.now()}@example.com`;
		const password = "Password123!";

		const signUpResponse = await apiAuth.handler(
			new Request("http://localhost:4002/auth/sign-up/email", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					"CF-Connecting-IP": await signupIp(10),
				},
				body: JSON.stringify({ name: "Test User", email, password }),
			}),
		);

		expect(signUpResponse.status).toBe(200);

		// Get the user from the database
		const user = await db.query.user.findFirst({
			where: {
				email: {
					eq: email,
				},
			},
		});

		expect(user).not.toBeNull();
		expect(user?.email).toBe(email);

		// In self-hosted mode, email should be automatically verified
		expect(user?.emailVerified).toBe(true);
	});

	async function signUp(email: string) {
		const response = await apiAuth.handler(
			new Request("http://localhost:4002/auth/sign-up/email", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					"CF-Connecting-IP": await signupIp(11),
				},
				body: JSON.stringify({
					name: "Test User",
					email,
					password: "Password123!",
				}),
			}),
		);
		expect(response.status).toBe(200);

		return await db.query.user.findFirst({
			where: { email: { eq: email } },
		});
	}

	test("never auto-verifies an instance admin email on signup", async () => {
		if (process.env.HOSTED === "true") {
			return;
		}

		const email = `test-admin-${Date.now()}@example.com`;
		const previous = process.env.ADMIN_FULL_ACCESS_EMAILS;
		process.env.ADMIN_FULL_ACCESS_EMAILS = email;
		try {
			const user = await signUp(email);
			expect(user?.emailVerified).toBe(false);
		} finally {
			process.env.ADMIN_FULL_ACCESS_EMAILS = previous;
		}
	});

	test("never auto-verifies an email with a pending invitation on signup", async () => {
		if (process.env.HOSTED === "true") {
			return;
		}

		const [inviter] = await db
			.insert(tables.user)
			.values({
				id: `inviter-${Date.now()}`,
				name: "Inviter",
				email: `inviter-${Date.now()}@example.com`,
				emailVerified: true,
			})
			.returning();
		const [organization] = await db
			.insert(tables.organization)
			.values({ name: "Invited Org" })
			.returning();
		const email = `test-invited-${Date.now()}@example.com`;
		await db.insert(tables.organizationInvitation).values({
			organizationId: organization.id,
			email,
			token: `token-${Date.now()}`,
			invitedById: inviter.id,
			expiresAt: new Date(Date.now() + 86_400_000),
		});

		const user = await signUp(email);
		expect(user?.emailVerified).toBe(false);
	});

	test.each([
		["the invited address", "invited-hook@example.com", true],
		["a different address", "admin-hook@example.com", false],
	])(
		"self-hosted org invite signup with %s sets emailVerified=%s",
		async (_label, email, verified) => {
			if (process.env.HOSTED === "true") {
				return;
			}

			const [inviter] = await db
				.insert(tables.user)
				.values({
					name: "Inviter",
					email: `inviter-hook-${Date.now()}@example.com`,
					emailVerified: true,
				})
				.returning();
			const [organization] = await db
				.insert(tables.organization)
				.values({ name: "Invite hook org" })
				.returning();
			const token = `invite-hook-${Date.now()}`;
			await db.insert(tables.organizationInvitation).values({
				organizationId: organization.id,
				email: "invited-hook@example.com",
				token,
				invitedById: inviter.id,
				expiresAt: new Date(Date.now() + 60 * 60 * 1000),
			});

			const signUpResponse = await apiAuth.handler(
				new Request("http://localhost:4002/auth/sign-up/email", {
					method: "POST",
					headers: {
						"Content-Type": "application/json",
						"CF-Connecting-IP": await signupIp(30),
						Cookie: `ploy_org_invitation=${token}`,
					},
					body: JSON.stringify({
						name: "Test User",
						email,
						password: "Password123!",
					}),
				}),
			);
			expect(signUpResponse.status).toBe(200);

			const user = await db.query.user.findFirst({ where: { email } });
			expect(user?.emailVerified).toBe(verified);
			const member = await db.query.userOrganization.findFirst({
				where: { userId: user?.id, organizationId: organization.id },
			});
			expect(member).toBeDefined();
		},
	);
});

describe("Auth rate limiting", () => {
	beforeEach(async () => {
		// Clean up any existing data
		await Promise.all([
			db.delete(tables.userOrganization),
			db.delete(tables.project),
		]);

		await Promise.all([
			db.delete(tables.organization),
			db.delete(tables.user),
			db.delete(tables.account),
		]);

		// Clear Redis rate limit data
		await redisClient.flushdb();
	});

	afterEach(async () => {
		// Clean up after tests
		await Promise.all([
			db.delete(tables.userOrganization),
			db.delete(tables.project),
		]);

		await Promise.all([
			db.delete(tables.organization),
			db.delete(tables.user),
			db.delete(tables.account),
		]);

		// Clear Redis rate limit data
		await redisClient.flushdb();
	});

	test("should allow first signup request", async () => {
		const email = `test-${Date.now()}@example.com`;
		const password = "Password123!";
		const ipAddress = "192.168.1.100";

		// First signup should succeed
		const firstResponse = await apiAuth.handler(
			new Request("http://localhost:4002/auth/sign-up/email", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					"CF-Connecting-IP": ipAddress,
				},
				body: JSON.stringify({ name: "Test User", email, password }),
			}),
		);

		expect(firstResponse.status).toBe(200);
	});

	test("should return 429 with exponential backoff for repeated signup attempts", async () => {
		const password = "Password123!";
		const ipAddress = "192.168.1.101";

		// First signup attempt should succeed
		const email1 = `test1-${Date.now()}@example.com`;
		const firstResponse = await apiAuth.handler(
			new Request("http://localhost:4002/auth/sign-up/email", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					"CF-Connecting-IP": ipAddress,
				},
				body: JSON.stringify({ name: "Test User", email: email1, password }),
			}),
		);
		expect(firstResponse.status).toBe(200); // Should succeed

		// Second signup attempt should be rate limited for 1 minute
		const email2 = `test2-${Date.now()}@example.com`;
		const secondResponse = await apiAuth.handler(
			new Request("http://localhost:4002/auth/sign-up/email", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					"CF-Connecting-IP": ipAddress,
				},
				body: JSON.stringify({ name: "Test User", email: email2, password }),
			}),
		);

		expect(secondResponse.status).toBe(429);
		const secondBody = await secondResponse.json();
		expect(secondBody.error).toBe("too_many_requests");
		expect(secondBody.message).toContain("Too many signup attempts");
		expect(secondBody.retryAfter).toBeGreaterThan(50); // Should be around 60 seconds
		expect(secondBody.retryAfter).toBeLessThan(70); // Allow some variance
		expect(secondResponse.headers.get("Retry-After")).toBeDefined();

		// Third signup attempt should still be rate limited for same duration
		// (the count doesn't increase because the IP is already blocked)
		const email3 = `test3-${Date.now()}@example.com`;
		const thirdResponse = await apiAuth.handler(
			new Request("http://localhost:4002/auth/sign-up/email", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					"CF-Connecting-IP": ipAddress,
				},
				body: JSON.stringify({ name: "Test User", email: email3, password }),
			}),
		);

		expect(thirdResponse.status).toBe(429);
		const thirdBody = await thirdResponse.json();
		expect(thirdBody.error).toBe("too_many_requests");
		expect(thirdBody.retryAfter).toBeGreaterThan(50); // Should still be around 60 seconds
		expect(thirdBody.retryAfter).toBeLessThan(70); // Allow some variance
	});

	test("should handle different IP addresses independently", async () => {
		const password = "Password123!";
		const ipAddress1 = "192.168.1.102";
		const ipAddress2 = "192.168.1.103";

		// First request from first IP should succeed
		const email1 = `test-ip1-${Date.now()}@example.com`;
		const firstResponse = await apiAuth.handler(
			new Request("http://localhost:4002/auth/sign-up/email", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					"CF-Connecting-IP": ipAddress1,
				},
				body: JSON.stringify({ name: "Test User", email: email1, password }),
			}),
		);
		expect(firstResponse.status).toBe(200);

		// Second request from first IP should be rate limited
		const email2 = `test-ip1-2-${Date.now()}@example.com`;
		const secondResponse = await apiAuth.handler(
			new Request("http://localhost:4002/auth/sign-up/email", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					"CF-Connecting-IP": ipAddress1,
				},
				body: JSON.stringify({ name: "Test User", email: email2, password }),
			}),
		);
		expect(secondResponse.status).toBe(429);

		// But request from second IP should still work
		const emailIp2 = `test-ip2-${Date.now()}@example.com`;
		const ip2Response = await apiAuth.handler(
			new Request("http://localhost:4002/auth/sign-up/email", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					"CF-Connecting-IP": ipAddress2,
				},
				body: JSON.stringify({ name: "Test User", email: emailIp2, password }),
			}),
		);
		expect(ip2Response.status).toBe(200); // Should succeed (first attempt from this IP)
	});

	test("should prioritize CF-Connecting-IP over X-Forwarded-For header", async () => {
		const password = "Password123!";
		const cfIp = "192.168.1.104";
		const forwardedFor = "10.0.0.1, 172.16.0.1";

		// Test that CF-Connecting-IP takes precedence over X-Forwarded-For
		const email = `test-${Date.now()}@example.com`;
		const response = await apiAuth.handler(
			new Request("http://localhost:4002/auth/sign-up/email", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					"CF-Connecting-IP": cfIp,
					"X-Forwarded-For": forwardedFor,
				},
				body: JSON.stringify({ name: "Test User", email, password }),
			}),
		);

		expect(response.status).toBe(200);

		// Second request should be rate limited (using CF-Connecting-IP, not X-Forwarded-For)
		const email2 = `test2-${Date.now()}@example.com`;
		const response2 = await apiAuth.handler(
			new Request("http://localhost:4002/auth/sign-up/email", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					"CF-Connecting-IP": cfIp,
					"X-Forwarded-For": forwardedFor,
				},
				body: JSON.stringify({ name: "Test User", email: email2, password }),
			}),
		);

		expect(response2.status).toBe(429);
	});

	test("should handle alternative IP headers", async () => {
		const email = `test-${Date.now()}@example.com`;
		const password = "Password123!";
		const ipAddress = "192.168.1.105";

		// Test with X-Real-IP header when CF-Connecting-IP is not present
		const response = await apiAuth.handler(
			new Request("http://localhost:4002/auth/sign-up/email", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					"X-Real-IP": ipAddress,
				},
				body: JSON.stringify({ name: "Test User", email, password }),
			}),
		);

		expect(response.status).toBe(200);
	});

	test("should fallback to X-Forwarded-For when CF-Connecting-IP not present", async () => {
		const password = "Password123!";
		const forwardedFor = "192.168.1.107, 10.0.0.1, 172.16.0.1";

		// Test fallback to X-Forwarded-For (should use first IP: 192.168.1.107)
		const email = `test-${Date.now()}@example.com`;
		const response = await apiAuth.handler(
			new Request("http://localhost:4002/auth/sign-up/email", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					"X-Forwarded-For": forwardedFor,
				},
				body: JSON.stringify({ name: "Test User", email, password }),
			}),
		);

		expect(response.status).toBe(200);

		// Second request should be rate limited
		const email2 = `test2-${Date.now()}@example.com`;
		const response2 = await apiAuth.handler(
			new Request("http://localhost:4002/auth/sign-up/email", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					"X-Forwarded-For": forwardedFor,
				},
				body: JSON.stringify({ name: "Test User", email: email2, password }),
			}),
		);

		expect(response2.status).toBe(429);
	});

	test("should only rate limit signup endpoints", async () => {
		const ipAddress = "192.168.1.106";

		// Make 3 requests to a non-signup endpoint - should not be rate limited
		for (let i = 0; i < 3; i++) {
			const response = await apiAuth.handler(
				new Request("http://localhost:4002/auth/sign-in/email", {
					method: "POST",
					headers: {
						"Content-Type": "application/json",
						"CF-Connecting-IP": ipAddress,
					},
					body: JSON.stringify({
						email: `test-${Date.now()}-${i}@example.com`,
						password: "Password123!",
					}),
				}),
			);
			// These should fail due to invalid credentials, not rate limiting
			expect(response.status).not.toBe(429);
		}
	});

	// A bot flood used one fresh IP per sign-up but a single email domain;
	// its verification emails bounced until Ploy Email paused all sending.
	test("should limit signups per email domain across IPs", async () => {
		const password = "Password123!";
		const signUp = (email: string, ip: string) =>
			apiAuth.handler(
				new Request("http://localhost:4002/auth/sign-up/email", {
					method: "POST",
					headers: {
						"Content-Type": "application/json",
						"CF-Connecting-IP": ip,
					},
					body: JSON.stringify({ name: "a", email, password }),
				}),
			);

		for (let i = 0; i < SIGNUP_DOMAIN_LIMIT; i++) {
			const response = await signUp(
				`bot${i}-${Date.now()}@flood.example`,
				`10.20.0.${i + 1}`,
			);
			expect(response.status).toBe(200);
		}

		const blocked = await signUp(
			`bot-over-${Date.now()}@FLOOD.example`,
			"10.20.1.1",
		);
		expect(blocked.status).toBe(429);
		const body = await blocked.json();
		expect(body.error).toBe("too_many_requests");
		expect(body.message).toContain("Too many signups with this email domain");
		expect(body.retryAfter).toBeGreaterThan(3500);
		expect(body.retryAfter).toBeLessThanOrEqual(3600);

		// Other domains are unaffected
		const other = await signUp(`user-${Date.now()}@other.example`, "10.20.1.2");
		expect(other.status).toBe(200);
	});
});

describe("signupEmailDomain", () => {
	test("extracts the lowercased domain", () => {
		expect(signupEmailDomain("A@Example.COM ")).toBe("example.com");
		expect(signupEmailDomain("a@b@example.com")).toBe("example.com");
	});

	test("ignores values without a domain", () => {
		expect(signupEmailDomain(undefined)).toBeNull();
		expect(signupEmailDomain(42)).toBeNull();
		expect(signupEmailDomain("no-at-sign")).toBeNull();
		expect(signupEmailDomain("@example.com")).toBeNull();
		expect(signupEmailDomain("user@")).toBeNull();
	});
});

describe("signupBlockResponse", () => {
	test("returns the refusal as JSON the sign-up page can show", async () => {
		const response = signupBlockResponse({
			status: 400,
			error: "invalid_email",
			reason: "email_mail_host_disposable",
			message: "Use a different email address.",
		});
		expect(response.status).toBe(400);
		expect(response.headers.get("Content-Type")).toBe("application/json");
		expect(await response.json()).toEqual({
			error: "invalid_email",
			code: "email_mail_host_disposable",
			message: "Use a different email address.",
		});
	});
});
