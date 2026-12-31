import { HTTPException } from "hono/http-exception";

import { hasAdminFullAccess } from "@/middleware/admin.js";

import {
	and,
	db,
	eq,
	inArray,
	isNull,
	sql,
	OrganizationPlan,
	OrganizationRole,
	OrganizationStatus,
	tables,
} from "@meetploy/db";
import { logger } from "@meetploy/logger";
import { isPaidPlan } from "@meetploy/shared";

import type { Transaction } from "@/lib/organization-owners.js";
import type Stripe from "stripe";

export const TRIAL_PERIOD_DAYS = 7;

/** Subscription states that keep an organization on Pro. */
const ENTITLED_STATUSES: ReadonlySet<Stripe.Subscription.Status> = new Set([
	"trialing",
	"active",
	"past_due",
]);

/**
 * Whether new accounts must add a card and start the free trial during
 * onboarding. On by default for hosted Ploy, off for self-hosted instances;
 * SIGNUP_PAYMENT_REQUIRED overrides either.
 */
export function isSignupPaymentRequired(): boolean {
	return (process.env.SIGNUP_PAYMENT_REQUIRED ?? process.env.HOSTED) === "true";
}

export const ACCOUNT_INACTIVE_MESSAGE =
	"Add a payment method or redeem an invite code to start using Ploy.";
export const ORGANIZATION_INACTIVE_MESSAGE =
	"This organization has no subscription. Start one in Settings > Billing to use it.";

interface ActivatableOrganization {
	plan: OrganizationPlan;
	activatedAt: Date | null;
}

/**
 * An organization can be used once it is on a paid plan or was ever paid for
 * or unlocked with an invite code. Organizations that predate the payment
 * requirement were activated by migration, and downgraded ones stay activated.
 */
export function isOrganizationActive(org: ActivatableOrganization): boolean {
	return (
		!isSignupPaymentRequired() ||
		isPaidPlan(org.plan) ||
		org.activatedAt !== null
	);
}

async function findActivatableOrganization(organizationId: string) {
	return await db.query.organization.findFirst({
		where: { id: organizationId },
		columns: { plan: true, activatedAt: true },
	});
}

/** Throws 402 unless the organization may create or change anything. */
export async function assertOrganizationActive(
	organizationId: string,
): Promise<void> {
	if (!isSignupPaymentRequired()) {
		return;
	}
	const org = await findActivatableOrganization(organizationId);
	if (org && !isOrganizationActive(org)) {
		throw new HTTPException(402, { message: ORGANIZATION_INACTIVE_MESSAGE });
	}
}

/** Throws 402 unless the project's organization may deploy. */
export async function assertProjectOrganizationActive(
	projectId: string,
): Promise<void> {
	if (!isSignupPaymentRequired()) {
		return;
	}
	const project = await db.query.project.findFirst({
		where: { id: projectId },
		columns: { id: true },
		with: { organization: { columns: { plan: true, activatedAt: true } } },
	});
	if (project?.organization && !isOrganizationActive(project.organization)) {
		throw new HTTPException(402, { message: ORGANIZATION_INACTIVE_MESSAGE });
	}
}

/**
 * Keeps an organization from being created while its owner redeems a code. It
 * would miss the activation, and the used code could not be entered again.
 */
async function lockBetaAccess(tx: Transaction, userId: string): Promise<void> {
	await tx.execute(
		sql`SELECT pg_advisory_xact_lock(hashtextextended(${`beta-access:${userId}`}, 0))`,
	);
}

/**
 * When a user creates an organization, it starts activated only if payment is
 * not required or the user is a beta tester with a redeemed invite code.
 * Create the organization and its owner in the same transaction.
 */
export async function activatedAtForNewOrganization(
	tx: Transaction,
	userId: string,
): Promise<Date | null> {
	if (!isSignupPaymentRequired()) {
		return new Date();
	}
	await lockBetaAccess(tx, userId);
	const redeemed = await tx.query.inviteCodeUsage.findFirst({
		where: { userId },
		columns: { id: true },
	});
	return redeemed ? new Date() : null;
}

export interface OrganizationBilling {
	plan: OrganizationPlan;
	active: boolean;
	subscriptionStatus: string | null;
	trialEndsAt: Date | null;
	trialAvailable: boolean;
}

export function organizationBilling(
	org: ActivatableOrganization & {
		subscriptionStatus: string | null;
		stripeSubscriptionId: string | null;
		trialEndsAt: Date | null;
	},
): OrganizationBilling {
	return {
		plan: org.plan,
		active: isOrganizationActive(org),
		subscriptionStatus: org.subscriptionStatus,
		trialEndsAt: org.trialEndsAt,
		trialAvailable: !org.stripeSubscriptionId,
	};
}

/**
 * Whether the account is still locked: payment is required and the user is
 * neither an instance admin nor a member of any active organization. A locked
 * account can only finish onboarding (add a card or redeem an invite code),
 * manage its profile and accept invitations.
 */
export async function userNeedsPaymentMethod(user: {
	id: string;
	email: string;
	emailVerified: boolean;
}): Promise<boolean> {
	if (!isSignupPaymentRequired() || hasAdminFullAccess(user)) {
		return false;
	}

	const memberships = await db.query.userOrganization.findMany({
		where: { userId: user.id },
		columns: { id: true },
		with: {
			organization: {
				columns: { plan: true, status: true, activatedAt: true },
			},
		},
	});

	return !memberships.some(
		({ organization }) =>
			organization &&
			organization.status !== OrganizationStatus.DELETED &&
			isOrganizationActive(organization),
	);
}

function stripeId(value: string | { id: string } | null): string | null {
	if (!value) {
		return null;
	}
	return typeof value === "string" ? value : value.id;
}

/**
 * Mirrors a Stripe subscription onto its organization. Pass a freshly
 * retrieved subscription so out-of-order webhooks cannot apply stale state.
 */
export async function syncOrganizationSubscription(
	subscription: Stripe.Subscription,
): Promise<void> {
	const organizationId = subscription.metadata.organizationId;
	if (!organizationId) {
		logger.warn("Stripe subscription without organizationId metadata", {
			subscriptionId: subscription.id,
		});
		return;
	}

	const org = await db.query.organization.findFirst({
		where: { id: organizationId },
		columns: { id: true, plan: true, stripeSubscriptionId: true },
	});
	if (!org) {
		logger.warn("Stripe subscription for unknown organization", {
			subscriptionId: subscription.id,
			organizationId,
		});
		return;
	}

	const entitled = ENTITLED_STATUSES.has(subscription.status);

	// A late event for a replaced subscription must not touch the current one.
	if (
		org.stripeSubscriptionId &&
		org.stripeSubscriptionId !== subscription.id &&
		!entitled
	) {
		return;
	}

	// Enterprise is granted by an admin and is never changed by Stripe.
	const plan =
		org.plan === OrganizationPlan.ENTERPRISE
			? OrganizationPlan.ENTERPRISE
			: entitled
				? OrganizationPlan.PRO
				: OrganizationPlan.FREE;

	await db
		.update(tables.organization)
		.set({
			plan,
			stripeCustomerId: stripeId(subscription.customer),
			stripeSubscriptionId: subscription.id,
			subscriptionStatus: subscription.status,
			trialEndsAt: subscription.trial_end
				? new Date(subscription.trial_end * 1000)
				: null,
			...(entitled
				? {
						activatedAt: sql`coalesce(${tables.organization.activatedAt}, now())`,
					}
				: {}),
		})
		.where(eq(tables.organization.id, org.id));

	logger.info("Synced organization subscription", {
		organizationId: org.id,
		subscriptionId: subscription.id,
		status: subscription.status,
		plan,
	});
}

/** Serializes redeeming and deleting an invite code. */
export async function lockInviteCode(
	tx: Transaction,
	inviteCodeId: string,
): Promise<void> {
	await tx.execute(
		sql`SELECT pg_advisory_xact_lock(hashtextextended(${`invite-code:${inviteCodeId}`}, 0))`,
	);
}

export type RedeemInviteCodeResult = "redeemed" | "invalid" | "used";

/**
 * Redeems a one-use invite code for the user, which waives the card
 * requirement at signup. A used code is refused for everyone, including the
 * user who redeemed it, and stays used after their account is deleted.
 */
export async function redeemInviteCode(
	userId: string,
	code: string,
): Promise<RedeemInviteCodeResult> {
	const inviteCode = await db.query.inviteCode.findFirst({
		where: { code: code.trim() },
		columns: { id: true },
	});
	if (!inviteCode) {
		return "invalid";
	}

	return await db.transaction(async (tx) => {
		await lockInviteCode(tx, inviteCode.id);

		// An admin may have deleted the code before the lock was acquired.
		const current = await tx.query.inviteCode.findFirst({
			where: { id: inviteCode.id, code: code.trim() },
			columns: { id: true },
		});
		if (!current) {
			return "invalid";
		}

		const usage = await tx.query.inviteCodeUsage.findFirst({
			where: { inviteCodeId: inviteCode.id },
			columns: { id: true },
		});
		if (usage) {
			return "used";
		}

		await lockBetaAccess(tx, userId);
		await tx.insert(tables.inviteCodeUsage).values({
			inviteCodeId: inviteCode.id,
			userId,
		});

		// Beta access unlocks the organizations the user owns.
		const owned = await tx.query.userOrganization.findMany({
			where: { userId, role: OrganizationRole.OWNER },
			columns: { organizationId: true },
		});
		if (owned.length > 0) {
			await tx
				.update(tables.organization)
				.set({ activatedAt: new Date() })
				.where(
					and(
						inArray(
							tables.organization.id,
							owned.map(({ organizationId }) => organizationId),
						),
						isNull(tables.organization.activatedAt),
					),
				);
		}
		logger.info("Invite code redeemed", {
			userId,
			inviteCodeId: inviteCode.id,
		});
		return "redeemed";
	});
}
