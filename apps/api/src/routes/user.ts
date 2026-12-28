import { createRoute, OpenAPIHono } from "@hono/zod-openapi";
import { APIError } from "better-auth/api";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import {
	apiAuth as auth,
	checkExponentialRateLimit,
	resetExponentialRateLimit,
} from "@/auth/config.js";
import { redeemInviteCode, userNeedsPaymentMethod } from "@/lib/billing.js";
import { lockOrganizations } from "@/lib/organization-owners.js";
import { hasAdminFullAccess } from "@/middleware/admin.js";
import {
	requestEmailChange,
	verifyEmailChange,
} from "@/services/email-change.js";
import { ensureDefaultOrganization } from "@/utils/default-organization.js";

import {
	db,
	eq,
	and,
	inArray,
	ne,
	OrganizationRole,
	OrganizationStatus,
	RepositoryProvider,
	tables,
} from "@meetploy/db";

import type { ServerTypes } from "@/vars.js";
import type { ContentfulStatusCode } from "hono/utils/http-status";

export const user = new OpenAPIHono<ServerTypes>();

const publicUserSchema = z.object({
	id: z.string(),
	email: z.string(),
	name: z.string().nullable(),
	image: z.string().nullable(),
	onboardingCompleted: z.boolean(),
	emailVerified: z.boolean(),
	hasOrganization: z.boolean(),
	paymentMethodRequired: z.boolean().openapi({
		description:
			"Whether the user must add a card and start the free trial before finishing onboarding.",
	}),
	hasGitHubAccount: z.boolean(),
	isAdmin: z.boolean(),
	createdAt: z.date(),
	updatedAt: z.date(),
});

const get = createRoute({
	method: "get",
	path: "/me",
	request: {},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						user: publicUserSchema.openapi({}),
					}),
				},
			},
			description: "User response object.",
		},
	},
});

user.openapi(get, async (c) => {
	const authUser = c.get("user");

	if (!authUser) {
		throw new HTTPException(401, {
			message: "Unauthorized",
		});
	}

	const user = await db.query.user.findFirst({
		where: {
			id: authUser.id,
		},
	});
	if (!user) {
		throw new HTTPException(404, {
			message: "User not found",
		});
	}

	// Check if user has any organizations
	const userOrg = await db.query.userOrganization.findFirst({
		where: {
			userId: user.id,
		},
	});

	// Check if user has a GitHub account linked
	const githubAccount = await db.query.account.findFirst({
		where: {
			userId: user.id,
			providerId: "github",
		},
	});

	return c.json({
		user: {
			id: user.id,
			email: user.email,
			name: user.name,
			image: user.image,
			onboardingCompleted: user.onboardingCompleted,
			emailVerified: user.emailVerified,
			hasOrganization: !!userOrg,
			paymentMethodRequired: await userNeedsPaymentMethod(user),
			hasGitHubAccount: !!githubAccount,
			isAdmin: hasAdminFullAccess(user),
			createdAt: user.createdAt,
			updatedAt: user.updatedAt,
		},
	});
});

const updateUserSchema = z.object({
	name: z.string().optional(),
	email: z
		.string()
		.trim()
		.toLowerCase()
		.email("Invalid email address")
		.optional(),
});

const completeOnboardingSchema = z.object({});

const updatePasswordSchema = z.object({
	currentPassword: z.string().min(1, "Current password is required"),
	newPassword: z.string().min(8, "Password must be at least 8 characters"),
});

const deletePasskey = createRoute({
	method: "delete",
	path: "/me/passkeys/{id}",
	request: {
		params: z.object({
			id: z.string(),
		}),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
					}),
				},
			},
			description: "Passkey deleted successfully.",
		},
	},
});

user.openapi(deletePasskey, async (c) => {
	const authUser = c.get("user");

	if (!authUser) {
		throw new HTTPException(401, {
			message: "Unauthorized",
		});
	}

	const { id } = c.req.param();

	await db
		.delete(tables.passkey)
		.where(
			and(eq(tables.passkey.id, id), eq(tables.passkey.userId, authUser.id)),
		);

	return c.json({
		message: "Passkey deleted successfully",
	});
});

const updateUser = createRoute({
	method: "patch",
	path: "/me",
	request: {
		body: {
			content: {
				"application/json": {
					schema: updateUserSchema,
				},
			},
		},
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						user: publicUserSchema.openapi({}),
						message: z.string(),
					}),
				},
			},
			description: "User updated successfully.",
		},
		401: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
					}),
				},
			},
			description: "Unauthorized.",
		},
		404: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
					}),
				},
			},
			description: "User not found.",
		},
	},
});

user.openapi(updateUser, async (c) => {
	const authUser = c.get("user");

	if (!authUser) {
		throw new HTTPException(401, {
			message: "Unauthorized",
		});
	}

	const updateData = c.req.valid("json");

	const userRecord = await db.query.user.findFirst({
		where: {
			id: authUser.id,
		},
	});

	if (!userRecord) {
		throw new HTTPException(404, {
			message: "User not found",
		});
	}

	const emailChangeRequested =
		updateData.email !== undefined &&
		updateData.email !== userRecord.email.trim().toLowerCase();

	if (emailChangeRequested && updateData.email !== undefined) {
		const session = c.get("session");
		if (!session) {
			throw new HTTPException(401, { message: "Unauthorized" });
		}
		await requestEmailChange(userRecord, updateData.email, session.id);
	}

	const updatedUser =
		updateData.name === undefined
			? userRecord
			: (
					await db
						.update(tables.user)
						.set({ name: updateData.name })
						.where(eq(tables.user.id, authUser.id))
						.returning()
				)[0];

	// Check if user has any organizations
	const userOrg = await db.query.userOrganization.findFirst({
		where: {
			userId: updatedUser.id,
		},
	});

	// Check if user has a GitHub account linked
	const githubAccount = await db.query.account.findFirst({
		where: {
			userId: updatedUser.id,
			providerId: "github",
		},
	});

	return c.json({
		user: {
			id: updatedUser.id,
			email: updatedUser.email,
			name: updatedUser.name,
			image: updatedUser.image,
			onboardingCompleted: updatedUser.onboardingCompleted,
			emailVerified: updatedUser.emailVerified,
			hasOrganization: !!userOrg,
			paymentMethodRequired: await userNeedsPaymentMethod(updatedUser),
			hasGitHubAccount: !!githubAccount,
			isAdmin: hasAdminFullAccess(updatedUser),
			createdAt: updatedUser.createdAt,
			updatedAt: updatedUser.updatedAt,
		},
		message: emailChangeRequested
			? "Check your new email address to confirm the change. Your email stays unchanged until you verify it."
			: "User updated successfully",
	});
});

const verifyUserEmail = createRoute({
	method: "get",
	path: "/me/email/verify",
	request: { query: z.object({ token: z.string().regex(/^[a-f0-9]{64}$/) }) },
	responses: {
		302: { description: "Email verified; redirect to the dashboard." },
	},
});

user.openapi(verifyUserEmail, async (c) => {
	c.header("Cache-Control", "no-store");
	c.header("Referrer-Policy", "no-referrer");
	const authUser = c.get("user");
	if (!authUser) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}
	await verifyEmailChange(authUser.id, c.req.valid("query").token);
	return c.redirect(
		`${process.env.UI_URL ?? "http://localhost:3002"}/dashboard?emailVerified=true`,
		302,
	);
});

const updatePassword = createRoute({
	method: "put",
	path: "/password",
	request: {
		body: {
			content: {
				"application/json": {
					schema: updatePasswordSchema,
				},
			},
		},
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
					}),
				},
			},
			description: "Password updated successfully.",
		},
		401: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
					}),
				},
			},
			description: "Unauthorized or incorrect current password.",
		},
		404: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
					}),
				},
			},
			description: "User not found.",
		},
	},
});

user.openapi(updatePassword, async (c) => {
	const authUser = c.get("user");

	if (!authUser) {
		throw new HTTPException(401, {
			message: "Unauthorized",
		});
	}

	const { currentPassword, newPassword } = c.req.valid("json");

	// Forward the request headers as-is: over HTTPS the session cookie carries
	// the `__Secure-` prefix, which a hand-picked cookie name would miss.
	try {
		await auth.api.changePassword({
			body: {
				currentPassword,
				newPassword,
			},
			headers: c.req.raw.headers,
		});
	} catch (error) {
		// A wrong current password or a too-short new one is a client error,
		// not a 500.
		if (error instanceof APIError && error.statusCode < 500) {
			throw new HTTPException(error.statusCode as ContentfulStatusCode, {
				message: error.message,
			});
		}
		throw error;
	}

	return c.json({
		message: "Password updated successfully",
	});
});

const deleteUser = createRoute({
	method: "delete",
	path: "/me",
	request: {},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
					}),
				},
			},
			description: "User deleted successfully.",
		},
		401: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
					}),
				},
			},
			description: "Unauthorized.",
		},
		404: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
					}),
				},
			},
			description: "User not found.",
		},
		409: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
					}),
				},
			},
			description:
				"The user is the only owner of an organization with other members.",
		},
	},
});

user.openapi(deleteUser, async (c) => {
	const authUser = c.get("user");

	if (!authUser) {
		throw new HTTPException(401, {
			message: "Unauthorized",
		});
	}

	const userRecord = await db.query.user.findFirst({
		where: {
			id: authUser.id,
		},
	});

	if (!userRecord) {
		throw new HTTPException(404, {
			message: "User not found",
		});
	}

	await db.transaction(async (tx) => {
		// Waits for a repository that is being created for the user and holds
		// back new ones, so that none is missed below.
		await tx
			.select({ id: tables.user.id })
			.from(tables.user)
			.where(eq(tables.user.id, authUser.id))
			.for("update");

		const memberships = await tx.query.userOrganization.findMany({
			where: {
				userId: {
					eq: authUser.id,
				},
			},
			columns: {
				organizationId: true,
			},
		});
		const organizations = await lockOrganizations(
			tx,
			memberships.map((m) => m.organizationId),
		);
		const members =
			organizations.length === 0
				? []
				: await tx.query.userOrganization.findMany({
						where: {
							organizationId: {
								in: organizations.map((org) => org.id),
							},
						},
						columns: {
							organizationId: true,
							userId: true,
							role: true,
						},
					});

		// Soft-delete organizations where this user is the sole member so the
		// builder cleans up their projects and deployment storage.
		const soloOrgIds: string[] = [];
		const lastOwnerOf: string[] = [];
		for (const org of organizations) {
			const orgMembers = members.filter((m) => m.organizationId === org.id);
			const others = orgMembers.filter((m) => m.userId !== authUser.id);
			if (others.length === 0) {
				soloOrgIds.push(org.id);
			} else if (
				org.status !== OrganizationStatus.DELETED &&
				orgMembers.some(
					(m) => m.userId === authUser.id && m.role === OrganizationRole.OWNER,
				) &&
				!others.some((m) => m.role === OrganizationRole.OWNER)
			) {
				lastOwnerOf.push(org.name);
			}
		}

		if (lastOwnerOf.length > 0) {
			throw new HTTPException(409, {
				message: `You are the only owner of ${lastOwnerOf.join(", ")}. Make another member an owner or remove the other members before deleting your account.`,
			});
		}

		if (soloOrgIds.length > 0) {
			await tx
				.update(tables.organization)
				.set({ status: OrganizationStatus.DELETED })
				.where(inArray(tables.organization.id, soloOrgIds));
		}

		// Ploy Git repositories belong to their organization and stay with it,
		// whether or not the user is still a member.
		await tx
			.update(tables.repository)
			.set({ userId: null })
			.where(
				and(
					eq(tables.repository.userId, authUser.id),
					eq(tables.repository.provider, RepositoryProvider.PLOY),
					inArray(
						tables.repository.organizationId,
						tx
							.select({ id: tables.organization.id })
							.from(tables.organization)
							.where(
								ne(tables.organization.status, OrganizationStatus.DELETED),
							),
					),
				),
			);

		// The user's other repositories are deleted with the account and would
		// take their projects along, including those of organizations that stay
		// and those whose sandboxes and files still have to be cleaned up.
		const ownRepositories = await tx
			.select({ id: tables.repository.id })
			.from(tables.repository)
			.where(eq(tables.repository.userId, authUser.id))
			.for("update");
		if (ownRepositories.length > 0) {
			await tx
				.update(tables.project)
				.set({ repositoryId: null })
				.where(
					inArray(
						tables.project.repositoryId,
						ownRepositories.map((repository) => repository.id),
					),
				);
		}

		await tx.delete(tables.user).where(eq(tables.user.id, authUser.id));
	});

	await auth.api.signOut({
		headers: c.req.raw.headers,
	});

	return c.json({
		message: "Account deleted successfully",
	});
});

const ensureOrganization = createRoute({
	method: "post",
	path: "/me/organization",
	request: {},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						organizationId: z.string(),
					}),
				},
			},
			description:
				"The user's first organization, created as their own default organization when they had none.",
		},
	},
});

user.openapi(ensureOrganization, async (c) => {
	const authUser = c.get("user");

	if (!authUser) {
		throw new HTTPException(401, {
			message: "Unauthorized",
		});
	}

	return c.json({
		organizationId: await ensureDefaultOrganization(authUser.id),
	});
});

// Codes are short, so failed guesses back off exponentially per user.
const INVITE_CODE_RATE_LIMIT = {
	keyPrefix: "invite_code_redeem",
	baseDelayMs: 2_000,
	maxDelayMs: 60 * 60 * 1000,
};

const redeemInviteCodeRoute = createRoute({
	method: "post",
	path: "/me/invite-code",
	request: {
		body: {
			// Without this, @hono/zod-openapi skips validation for requests that
			// are not sent as JSON and the handler receives an empty body.
			required: true,
			content: {
				"application/json": {
					schema: z.object({
						code: z.string().trim().min(1).max(100),
					}),
				},
			},
		},
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
					}),
				},
			},
			description:
				"The invite code was redeemed; the user no longer needs a card to finish onboarding.",
		},
		400: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
					}),
				},
			},
			description: "The invite code does not exist or was already used.",
		},
		429: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
					}),
				},
			},
			description: "Too many attempts; try again later.",
		},
	},
});

user.openapi(redeemInviteCodeRoute, async (c) => {
	const authUser = c.get("user");

	if (!authUser) {
		throw new HTTPException(401, {
			message: "Unauthorized",
		});
	}

	const limit = await checkExponentialRateLimit(
		authUser.id,
		INVITE_CODE_RATE_LIMIT,
	);
	if (!limit.allowed) {
		const retryAfter = Math.max(
			1,
			Math.ceil((limit.resetTime - Date.now()) / 1000),
		);
		c.header("Retry-After", String(retryAfter));
		return c.json(
			{
				message: `Too many attempts. Try again in ${retryAfter} seconds.`,
			},
			429,
		);
	}

	const { code } = c.req.valid("json");
	const result = await redeemInviteCode(authUser.id, code);

	if (result === "invalid") {
		return c.json({ message: "Invalid invite code" }, 400);
	}
	if (result === "used") {
		return c.json({ message: "This invite code has already been used" }, 400);
	}

	await resetExponentialRateLimit(authUser.id, INVITE_CODE_RATE_LIMIT);
	return c.json({ message: "Invite code applied" }, 200);
});

const completeOnboarding = createRoute({
	method: "post",
	path: "/me/complete-onboarding",
	request: {
		body: {
			content: {
				"application/json": {
					schema: completeOnboardingSchema,
				},
			},
		},
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						user: publicUserSchema.openapi({}),
						message: z.string(),
					}),
				},
			},
			description: "Onboarding completed successfully.",
		},
		401: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
					}),
				},
			},
			description: "Unauthorized.",
		},
		402: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
					}),
				},
			},
			description: "A payment method is required before onboarding can finish.",
		},
		404: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
					}),
				},
			},
			description: "User not found.",
		},
	},
});

user.openapi(completeOnboarding, async (c) => {
	const authUser = c.get("user");

	if (!authUser) {
		throw new HTTPException(401, {
			message: "Unauthorized",
		});
	}

	const userRecord = await db.query.user.findFirst({
		where: {
			id: authUser.id,
		},
	});

	if (!userRecord) {
		throw new HTTPException(404, {
			message: "User not found",
		});
	}

	if (await userNeedsPaymentMethod(userRecord)) {
		throw new HTTPException(402, {
			message: "Add a payment method to start your free trial first",
		});
	}

	const [updatedUser] = await db
		.update(tables.user)
		.set({
			onboardingCompleted: true,
		})
		.where(eq(tables.user.id, authUser.id))
		.returning();

	// Check if user has any organizations
	const userOrg = await db.query.userOrganization.findFirst({
		where: {
			userId: updatedUser.id,
		},
	});

	// Check if user has a GitHub account linked
	const githubAccount = await db.query.account.findFirst({
		where: {
			userId: updatedUser.id,
			providerId: "github",
		},
	});

	return c.json({
		user: {
			id: updatedUser.id,
			email: updatedUser.email,
			name: updatedUser.name,
			image: updatedUser.image,
			onboardingCompleted: updatedUser.onboardingCompleted,
			emailVerified: updatedUser.emailVerified,
			hasOrganization: !!userOrg,
			paymentMethodRequired: await userNeedsPaymentMethod(updatedUser),
			hasGitHubAccount: !!githubAccount,
			isAdmin: hasAdminFullAccess(updatedUser),
			createdAt: updatedUser.createdAt,
			updatedAt: updatedUser.updatedAt,
		},
		message: "Onboarding completed successfully",
	});
});
