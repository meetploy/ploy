import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { eq } from "drizzle-orm";
import {
	afterAll,
	beforeAll,
	beforeEach,
	describe,
	expect,
	test,
} from "vitest";

import {
	AUTH_BLOCKED_EMAIL_DOMAINS_SETTING_ID,
	DEFAULT_AUTH_BLOCKED_EMAIL_DOMAINS,
	SANDBOX_MACHINE_TYPE_ORGANIZATIONS_SETTING_ID,
} from "@meetploy/shared";

import { db } from "./db.js";
import { systemSetting } from "./schema.js";
import {
	getAuthBlockedEmailDomains,
	getSandboxMachineTypeOrganizations,
	setSandboxMachineTypeOrganization,
	updateAuthBlockedEmailDomains,
} from "./system-settings.js";

const migrationsDir = join(
	dirname(fileURLToPath(import.meta.url)),
	"..",
	"migrations",
);

function restrictionsMigration(): string {
	const folder = readdirSync(migrationsDir).find((name) =>
		name.endsWith("_auth_email_restrictions"),
	);
	if (!folder) {
		throw new Error("auth_email_restrictions migration not found");
	}
	return readFileSync(join(migrationsDir, folder, "migration.sql"), "utf8");
}

describe("auth_email_restrictions migration", () => {
	test("backfills existing auth bindings with the restrictive defaults", () => {
		const sql = restrictionsMigration();
		expect(sql).toContain(
			'ADD COLUMN "allow_plus_addresses" boolean DEFAULT false NOT NULL',
		);
		expect(sql).toContain(
			'ADD COLUMN "block_disposable_emails" boolean DEFAULT true NOT NULL',
		);
	});

	test("seeds the blocked domains with the starter list", () => {
		const match =
			/VALUES \('auth_blocked_email_domains', true, '(\[.*\])'\)/.exec(
				restrictionsMigration(),
			);
		expect(match).not.toBeNull();
		expect(JSON.parse(match![1])).toEqual([
			...DEFAULT_AUTH_BLOCKED_EMAIL_DOMAINS,
		]);
	});
});

describe("blocked registration domains setting", () => {
	let original: typeof systemSetting.$inferSelect | undefined;

	beforeAll(async () => {
		original = await db.query.systemSetting.findFirst({
			where: { id: AUTH_BLOCKED_EMAIL_DOMAINS_SETTING_ID },
		});
	});

	afterAll(async () => {
		await db
			.delete(systemSetting)
			.where(eq(systemSetting.id, AUTH_BLOCKED_EMAIL_DOMAINS_SETTING_ID));
		if (original) {
			await db.insert(systemSetting).values(original);
		}
	});

	test("falls back to the starter list while nothing is stored", async () => {
		await db
			.delete(systemSetting)
			.where(eq(systemSetting.id, AUTH_BLOCKED_EMAIL_DOMAINS_SETTING_ID));
		expect(await getAuthBlockedEmailDomains()).toEqual([
			...DEFAULT_AUTH_BLOCKED_EMAIL_DOMAINS,
		]);
	});

	test("stores updates normalized, deduplicated and sorted", async () => {
		const stored = await updateAuthBlockedEmailDomains(() => [
			"Zeta-Mail.com",
			"alpha-mail.com",
			"zeta-mail.com",
			"not a domain",
		]);
		expect(stored).toEqual(["alpha-mail.com", "zeta-mail.com"]);
		expect(await getAuthBlockedEmailDomains()).toEqual(stored);

		const cleared = await updateAuthBlockedEmailDomains(() => []);
		expect(cleared).toEqual([]);
		expect(await getAuthBlockedEmailDomains()).toEqual([]);
	});

	test("serializes concurrent edits instead of losing one", async () => {
		await updateAuthBlockedEmailDomains(() => []);
		await Promise.all(
			["one-mail.com", "two-mail.com", "three-mail.com"].map((domain) =>
				updateAuthBlockedEmailDomains((current) => [...current, domain]),
			),
		);
		expect(await getAuthBlockedEmailDomains()).toEqual([
			"one-mail.com",
			"three-mail.com",
			"two-mail.com",
		]);
	});
});

describe("organizations that may choose a sandbox machine size", () => {
	const SETTING = SANDBOX_MACHINE_TYPE_ORGANIZATIONS_SETTING_ID;
	const clear = async () =>
		await db.delete(systemSetting).where(eq(systemSetting.id, SETTING));
	let original: typeof systemSetting.$inferSelect | undefined;

	beforeAll(async () => {
		original = await db.query.systemSetting.findFirst({
			where: { id: SETTING },
		});
	});
	beforeEach(clear);
	afterAll(async () => {
		await clear();
		if (original) {
			await db.insert(systemSetting).values(original);
		}
	});

	test("nobody is on the list until somebody is added", async () => {
		expect(await getSandboxMachineTypeOrganizations()).toEqual([]);
	});

	test("adds and removes one organization without touching the others", async () => {
		expect(await setSandboxMachineTypeOrganization("one", true)).toEqual([
			"one",
		]);
		await setSandboxMachineTypeOrganization("two", true);
		await setSandboxMachineTypeOrganization("one", true);
		expect((await getSandboxMachineTypeOrganizations()).sort()).toEqual([
			"one",
			"two",
		]);
		expect(await setSandboxMachineTypeOrganization("one", false)).toEqual([
			"two",
		]);
		expect(await getSandboxMachineTypeOrganizations()).toEqual(["two"]);
	});

	test("concurrent changes do not lose one", async () => {
		await Promise.all(
			["one", "two", "three"].map((id) =>
				setSandboxMachineTypeOrganization(id, true),
			),
		);
		expect((await getSandboxMachineTypeOrganizations()).sort()).toEqual([
			"one",
			"three",
			"two",
		]);
	});

	test.each([
		["not JSON", true, []],
		['{"one":true}', true, []],
		['["one",7,null]', true, ["one"]],
		['["one"]', false, []],
	])(
		"a stored %s (enabled: %s) allows %j",
		async (value, enabled, expected) => {
			await db.insert(systemSetting).values({ id: SETTING, enabled, value });
			expect(await getSandboxMachineTypeOrganizations()).toEqual(expected);
		},
	);
});
