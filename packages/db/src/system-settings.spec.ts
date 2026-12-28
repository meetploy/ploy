import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, test } from "vitest";

import {
	AUTH_BLOCKED_EMAIL_DOMAINS_SETTING_ID,
	DEFAULT_AUTH_BLOCKED_EMAIL_DOMAINS,
} from "@meetploy/shared";

import { db } from "./db.js";
import { systemSetting } from "./schema.js";
import {
	getAuthBlockedEmailDomains,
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
