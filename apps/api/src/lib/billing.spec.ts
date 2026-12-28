import {
	afterAll,
	afterEach,
	beforeEach,
	describe,
	expect,
	test,
} from "vitest";

import {
	db,
	eq,
	OrganizationPlan,
	OrganizationRole,
	tables,
} from "@meetploy/db";

import {
	activatedAtForNewOrganization,
	assertOrganizationActive,
	assertProjectOrganizationActive,
	redeemInviteCode,
	syncOrganizationSubscription,
	userNeedsPaymentMethod,
} from "./billing.js";

import type Stripe from "stripe";

const ORG_ID = "billing-spec-org";
const OTHER_ORG_ID = "billing-spec-other-org";
const USER_ID = "billing-spec-user";
const OTHER_USER_ID = "billing-spec-other-user";
const CODE = "billing-spec-code";

async function cleanup(): Promise<void> {
	await db.delete(tables.inviteCode).where(eq(tables.inviteCode.code, CODE));
	await db
		.delete(tables.userOrganization)
		.where(eq(tables.userOrganization.userId, USER_ID));
	for (const id of [USER_ID, OTHER_USER_ID]) {
		await db.delete(tables.user).where(eq(tables.user.id, id));
	}
	for (const id of [ORG_ID, OTHER_ORG_ID]) {
		await db.delete(tables.organization).where(eq(tables.organization.id, id));
	}
}

function subscription(
	overrides: Partial<Stripe.Subscription> = {},
): Stripe.Subscription {
	return {
		id: "sub_spec",
		customer: "cus_spec",
		status: "trialing",
		trial_end: 1_900_000_000,
		metadata: { organizationId: ORG_ID },
		...overrides,
	} as Stripe.Subscription;
}

async function organization() {
	return await db.query.organization.findFirst({ where: { id: ORG_ID } });
}

const previousSetting = process.env.SIGNUP_PAYMENT_REQUIRED;

beforeEach(async () => {
	await cleanup();
	await db.insert(tables.organization).values([
		{ id: ORG_ID, name: "Billing spec" },
		{ id: OTHER_ORG_ID, name: "Billing spec team" },
	]);
	await db.insert(tables.user).values([
		{
			id: USER_ID,
			name: "Billing spec",
			email: "billing-spec@example.test",
			emailVerified: true,
		},
		{
			id: OTHER_USER_ID,
			name: "Billing spec other",
			email: "billing-spec-other@example.test",
			emailVerified: true,
		},
	]);
	await db.insert(tables.inviteCode).values({ code: CODE });
	await db.insert(tables.userOrganization).values({
		userId: USER_ID,
		organizationId: ORG_ID,
		role: OrganizationRole.OWNER,
	});
	process.env.SIGNUP_PAYMENT_REQUIRED = "true";
});

afterEach(() => {
	if (previousSetting === undefined) {
		delete process.env.SIGNUP_PAYMENT_REQUIRED;
	} else {
		process.env.SIGNUP_PAYMENT_REQUIRED = previousSetting;
	}
});

afterAll(cleanup);

async function activate(id: string): Promise<void> {
	await db
		.update(tables.organization)
		.set({ activatedAt: new Date() })
		.where(eq(tables.organization.id, id));
}

describe("userNeedsPaymentMethod", () => {
	const newUser = {
		id: USER_ID,
		email: "billing-spec@example.test",
		emailVerified: true,
	};

	test("locks a new owner of an organization that never paid", async () => {
		expect(await userNeedsPaymentMethod(newUser)).toBe(true);
	});

	test("is off when signup payment is disabled", async () => {
		process.env.SIGNUP_PAYMENT_REQUIRED = "false";
		expect(await userNeedsPaymentMethod(newUser)).toBe(false);
	});

	test("unlocks once an organization is on a paid plan", async () => {
		await db
			.update(tables.organization)
			.set({ plan: OrganizationPlan.PRO })
			.where(eq(tables.organization.id, ORG_ID));
		expect(await userNeedsPaymentMethod(newUser)).toBe(false);
	});

	test("unlocks with a redeemed invite code", async () => {
		expect(await redeemInviteCode(USER_ID, ` ${CODE} `)).toBe("redeemed");
		expect(await userNeedsPaymentMethod(newUser)).toBe(false);
		expect((await organization())?.activatedAt).not.toBeNull();
	});

	test("keeps a downgraded organization usable", async () => {
		await activate(ORG_ID);
		expect(await userNeedsPaymentMethod(newUser)).toBe(false);
	});

	test("unlocks members of an active team", async () => {
		await activate(OTHER_ORG_ID);
		await db.insert(tables.userOrganization).values({
			userId: USER_ID,
			organizationId: OTHER_ORG_ID,
			role: OrganizationRole.DEVELOPER,
		});
		expect(await userNeedsPaymentMethod(newUser)).toBe(false);
	});

	test("stays locked as a member of a team that never paid", async () => {
		await db.insert(tables.userOrganization).values({
			userId: USER_ID,
			organizationId: OTHER_ORG_ID,
			role: OrganizationRole.DEVELOPER,
		});
		expect(await userNeedsPaymentMethod(newUser)).toBe(true);
	});

	test("does not lock instance admins", async () => {
		const previous = process.env.ADMIN_FULL_ACCESS_EMAILS;
		process.env.ADMIN_FULL_ACCESS_EMAILS = newUser.email;
		try {
			expect(await userNeedsPaymentMethod(newUser)).toBe(false);
		} finally {
			process.env.ADMIN_FULL_ACCESS_EMAILS = previous;
		}
	});
});

describe("assertOrganizationActive", () => {
	test("rejects an organization that never paid with 402", async () => {
		await expect(assertOrganizationActive(ORG_ID)).rejects.toMatchObject({
			status: 402,
		});
		await expect(assertProjectOrganizationActive("missing")).resolves.toBe(
			undefined,
		);
	});

	test("accepts paid and activated organizations", async () => {
		await activate(ORG_ID);
		await expect(assertOrganizationActive(ORG_ID)).resolves.toBe(undefined);
	});

	test("starts organizations of beta testers activated", async () => {
		expect(await activatedAtForNewOrganization(USER_ID)).toBeNull();
		await redeemInviteCode(USER_ID, CODE);
		expect(await activatedAtForNewOrganization(USER_ID)).toBeInstanceOf(Date);
	});
});

describe("redeemInviteCode", () => {
	test("rejects unknown codes", async () => {
		expect(await redeemInviteCode(USER_ID, "no-such-code")).toBe("invalid");
	});

	test("is one-use but idempotent for the user who redeemed it", async () => {
		expect(await redeemInviteCode(USER_ID, CODE)).toBe("redeemed");
		expect(await redeemInviteCode(USER_ID, CODE)).toBe("redeemed");
		expect(await redeemInviteCode(OTHER_USER_ID, CODE)).toBe("used");
	});
});

describe("syncOrganizationSubscription", () => {
	test("puts a trialing organization on Pro and records the trial end", async () => {
		await syncOrganizationSubscription(subscription());

		const org = await organization();
		expect(org?.plan).toBe(OrganizationPlan.PRO);
		expect(org?.subscriptionStatus).toBe("trialing");
		expect(org?.stripeCustomerId).toBe("cus_spec");
		expect(org?.stripeSubscriptionId).toBe("sub_spec");
		expect(org?.trialEndsAt?.getTime()).toBe(1_900_000_000 * 1000);
		expect(org?.activatedAt).not.toBeNull();
	});

	test("drops the organization to Free when the subscription ends", async () => {
		await syncOrganizationSubscription(subscription());
		await syncOrganizationSubscription(
			subscription({ status: "canceled", trial_end: null }),
		);

		const org = await organization();
		expect(org?.plan).toBe(OrganizationPlan.FREE);
		expect(org?.subscriptionStatus).toBe("canceled");
		// A downgraded organization stays usable on the Free plan.
		expect(org?.activatedAt).not.toBeNull();
	});

	test("ignores a late cancellation of a replaced subscription", async () => {
		await syncOrganizationSubscription(subscription({ id: "sub_current" }));
		await syncOrganizationSubscription(
			subscription({ id: "sub_old", status: "canceled" }),
		);

		const org = await organization();
		expect(org?.plan).toBe(OrganizationPlan.PRO);
		expect(org?.stripeSubscriptionId).toBe("sub_current");
	});

	test("keeps an admin-granted Enterprise plan", async () => {
		await db
			.update(tables.organization)
			.set({ plan: OrganizationPlan.ENTERPRISE })
			.where(eq(tables.organization.id, ORG_ID));

		await syncOrganizationSubscription(subscription({ status: "canceled" }));

		expect((await organization())?.plan).toBe(OrganizationPlan.ENTERPRISE);
	});
});
