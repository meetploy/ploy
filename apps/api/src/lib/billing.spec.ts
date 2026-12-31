import {
	afterAll,
	afterEach,
	beforeEach,
	describe,
	expect,
	test,
	vi,
} from "vitest";

import {
	db,
	eq,
	OrganizationPlan,
	OrganizationRole,
	sql,
	tables,
} from "@meetploy/db";

import {
	activatedAtForNewOrganization,
	assertOrganizationActive,
	assertProjectOrganizationActive,
	lockInviteCode,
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
	const code = await db.query.inviteCode.findFirst({ where: { code: CODE } });
	if (code) {
		await db
			.delete(tables.inviteCodeUsage)
			.where(eq(tables.inviteCodeUsage.inviteCodeId, code.id));
		await db.delete(tables.inviteCode).where(eq(tables.inviteCode.id, code.id));
	}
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
		const activatedAt = () =>
			db.transaction((tx) => activatedAtForNewOrganization(tx, USER_ID));
		expect(await activatedAt()).toBeNull();
		await redeemInviteCode(USER_ID, CODE);
		expect(await activatedAt()).toBeInstanceOf(Date);
	});
});

describe("redeemInviteCode", () => {
	test("rejects unknown codes", async () => {
		expect(await redeemInviteCode(USER_ID, "no-such-code")).toBe("invalid");
	});

	const usages = async () => {
		const code = await db.query.inviteCode.findFirst({ where: { code: CODE } });
		return await db.query.inviteCodeUsage.findMany({
			where: { inviteCodeId: code?.id ?? "" },
		});
	};

	test("refuses a used code for everyone, without activating anything", async () => {
		expect(await redeemInviteCode(USER_ID, CODE)).toBe("redeemed");
		const [usage] = await usages();
		await db
			.update(tables.organization)
			.set({ activatedAt: null })
			.where(eq(tables.organization.id, ORG_ID));
		await db.insert(tables.userOrganization).values({
			userId: OTHER_USER_ID,
			organizationId: OTHER_ORG_ID,
			role: OrganizationRole.OWNER,
		});

		expect(await redeemInviteCode(USER_ID, CODE)).toBe("used");
		expect(await redeemInviteCode(OTHER_USER_ID, CODE)).toBe("used");

		expect((await organization())?.activatedAt).toBeNull();
		expect(
			(await db.query.organization.findFirst({ where: { id: OTHER_ORG_ID } }))
				?.activatedAt,
		).toBeNull();
		expect(await usages()).toEqual([usage]);
	});

	test.each([
		["the same user", [USER_ID, USER_ID, USER_ID]],
		["different users", [USER_ID, OTHER_USER_ID]],
	])("lets one of several concurrent attempts by %s win", async (_, ids) => {
		const results = await Promise.all(
			ids.map((id) => redeemInviteCode(id, CODE)),
		);
		expect(results.filter((result) => result === "redeemed")).toHaveLength(1);
		expect(results.filter((result) => result === "used")).toHaveLength(
			ids.length - 1,
		);
		expect(await usages()).toHaveLength(1);
	});

	test("keeps a code used after the account that redeemed it is deleted", async () => {
		await redeemInviteCode(USER_ID, CODE);
		await db.delete(tables.user).where(eq(tables.user.id, USER_ID));

		expect(await usages()).toMatchObject([{ userId: null }]);
		expect(await redeemInviteCode(OTHER_USER_ID, CODE)).toBe("used");
		expect(
			await db.transaction((tx) =>
				activatedAtForNewOrganization(tx, OTHER_USER_ID),
			),
		).toBeNull();
	});

	test("refuses a code that is deleted while the redemption waits for it", async () => {
		const code = await db.query.inviteCode.findFirst({ where: { code: CODE } });
		let redemption: Promise<string> | undefined;
		await db.transaction(async (tx) => {
			await lockInviteCode(tx, code?.id ?? "");
			redemption = redeemInviteCode(USER_ID, CODE);
			await vi.waitFor(
				async () => {
					const waiting = await db.execute(
						sql`SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND NOT granted AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`,
					);
					expect(waiting.rows).toHaveLength(1);
				},
				{ timeout: 5000 },
			);
			await tx
				.delete(tables.inviteCode)
				.where(eq(tables.inviteCode.code, CODE));
		});

		expect(await redemption).toBe("invalid");
		expect((await organization())?.activatedAt).toBeNull();
	});

	test("activates an organization that is created during the redemption", async () => {
		let redemption: Promise<string> | undefined;
		await db.transaction(async (tx) => {
			const activatedAt = await activatedAtForNewOrganization(tx, USER_ID);
			expect(activatedAt).toBeNull();
			redemption = redeemInviteCode(USER_ID, CODE);
			await new Promise((resolve) => setTimeout(resolve, 200));
			await tx
				.update(tables.organization)
				.set({ activatedAt })
				.where(eq(tables.organization.id, OTHER_ORG_ID));
			await tx.insert(tables.userOrganization).values({
				userId: USER_ID,
				organizationId: OTHER_ORG_ID,
				role: OrganizationRole.OWNER,
			});
		});

		expect(await redemption).toBe("redeemed");
		expect(
			(await db.query.organization.findFirst({ where: { id: OTHER_ORG_ID } }))
				?.activatedAt,
		).not.toBeNull();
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
