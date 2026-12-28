import { Hono } from "hono";
import {
	afterAll,
	afterEach,
	beforeEach,
	describe,
	expect,
	test,
} from "vitest";

import { db, eq, OrganizationRole, tables } from "@meetploy/db";

import {
	isAllowedForInactiveAccount,
	organizationIdForPath,
	requireActiveAccount,
} from "./activation.js";

import type { ServerTypes } from "@/vars.js";

const USER_ID = "activation-spec-user";
const OWN_ORG = "activation-spec-own";
const SECOND_ORG = "activation-spec-second";

const app = new Hono<ServerTypes>();
app.use("*", async (c, next) => {
	c.set("user", {
		id: USER_ID,
		name: "Activation spec",
		email: "activation-spec@example.test",
		emailVerified: true,
		createdAt: new Date(),
		updatedAt: new Date(),
		image: null,
	});
	await next();
});
app.use("*", requireActiveAccount());
app.all("*", (c) => c.json({ ok: true }));

const request = async (method: string, path: string) =>
	(await app.request(path, { method })).status;

async function cleanup(): Promise<void> {
	await db
		.delete(tables.userOrganization)
		.where(eq(tables.userOrganization.userId, USER_ID));
	await db.delete(tables.user).where(eq(tables.user.id, USER_ID));
	for (const id of [OWN_ORG, SECOND_ORG]) {
		await db.delete(tables.organization).where(eq(tables.organization.id, id));
	}
}

const previousSetting = process.env.SIGNUP_PAYMENT_REQUIRED;

beforeEach(async () => {
	await cleanup();
	await db.insert(tables.user).values({
		id: USER_ID,
		name: "Activation spec",
		email: "activation-spec@example.test",
		emailVerified: true,
	});
	await db.insert(tables.organization).values([
		{ id: OWN_ORG, name: "Own" },
		{ id: SECOND_ORG, name: "Second" },
	]);
	await db.insert(tables.userOrganization).values([
		{ userId: USER_ID, organizationId: OWN_ORG, role: OrganizationRole.OWNER },
		{
			userId: USER_ID,
			organizationId: SECOND_ORG,
			role: OrganizationRole.OWNER,
		},
	]);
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

describe("path helpers", () => {
	test("only onboarding surfaces are open to a locked account", () => {
		expect(isAllowedForInactiveAccount("POST", "/user/me/invite-code")).toBe(
			true,
		);
		expect(isAllowedForInactiveAccount("POST", "/billing/o/checkout")).toBe(
			true,
		);
		expect(isAllowedForInactiveAccount("GET", "/user/invitations")).toBe(true);
		expect(
			isAllowedForInactiveAccount("POST", "/user/invitations/i/accept"),
		).toBe(true);
		expect(isAllowedForInactiveAccount("GET", "/orgs")).toBe(true);
		expect(isAllowedForInactiveAccount("GET", "/orgs/o")).toBe(true);
		expect(isAllowedForInactiveAccount("POST", "/orgs")).toBe(false);
		expect(isAllowedForInactiveAccount("GET", "/orgs/o/projects")).toBe(false);
		expect(isAllowedForInactiveAccount("POST", "/projects")).toBe(false);
	});

	test("finds the organization of /orgs sub-resources", () => {
		expect(organizationIdForPath("/orgs/o/databases")).toBe("o");
		expect(organizationIdForPath("/orgs/o")).toBeNull();
		expect(organizationIdForPath("/projects/p/deploy")).toBeNull();
	});
});

describe("requireActiveAccount", () => {
	test("keeps a locked account on onboarding", async () => {
		expect(await request("GET", "/user/me")).toBe(200);
		expect(await request("POST", "/user/me/invite-code")).toBe(200);
		expect(await request("POST", `/billing/${OWN_ORG}/checkout`)).toBe(200);
		expect(await request("GET", "/orgs")).toBe(200);

		expect(await request("POST", "/orgs")).toBe(402);
		expect(await request("POST", "/projects")).toBe(402);
		expect(await request("GET", `/orgs/${OWN_ORG}/projects`)).toBe(402);
		expect(await request("POST", "/deployments/d/retry")).toBe(402);
		expect(await request("GET", "/search")).toBe(402);
	});

	test("blocks changes to an organization that never paid", async () => {
		await db
			.update(tables.organization)
			.set({ activatedAt: new Date() })
			.where(eq(tables.organization.id, OWN_ORG));

		expect(await request("POST", `/orgs/${OWN_ORG}/databases`)).toBe(200);
		expect(await request("GET", `/orgs/${SECOND_ORG}/databases`)).toBe(200);
		expect(await request("POST", `/orgs/${SECOND_ORG}/databases`)).toBe(402);
	});

	test("does nothing when signup payment is not required", async () => {
		process.env.SIGNUP_PAYMENT_REQUIRED = "false";
		expect(await request("POST", "/projects")).toBe(200);
		expect(await request("POST", `/orgs/${SECOND_ORG}/databases`)).toBe(200);
	});
});
