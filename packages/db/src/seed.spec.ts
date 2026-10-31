import { verifyPassword } from "better-auth/crypto";
import { expect, test, vi } from "vitest";

import "./seed.js";

vi.mock("./seed-environment.js", () => ({
	assertLocalSeedEnvironment: vi.fn(),
}));

const fixture = vi.hoisted(() => ({
	rows: new Map<string, Record<string, unknown>>(),
	closed: false,
}));

vi.mock("@meetploy/cache", () => ({ closeRedisClient: vi.fn() }));
vi.mock("./index.js", () => {
	const tables = Object.fromEntries(
		[
			"installation",
			"user",
			"account",
			"organization",
			"userOrganization",
			"project",
			"repository",
			"inviteCode",
		].map((name) => [name, { name, id: name, code: name }]),
	);
	return {
		tables,
		OrganizationPlan: { PRO: "pro" },
		OrganizationRole: { OWNER: "owner" },
		db: {
			insert: (table: { name: string }) => ({
				values: (row: Record<string, unknown>) => ({
					onConflictDoUpdate: () => {
						fixture.rows.set(table.name, row);
					},
				}),
			}),
			update: () => ({ set: () => ({ where: vi.fn() }) }),
		},
		closeDatabase: () => {
			fixture.closed = true;
		},
	};
});

test("seeds a working email/password login without GitHub", async () => {
	await vi.waitFor(() => expect(fixture.closed).toBe(true));
	const account = fixture.rows.get("account");
	expect(account?.providerId).toBe("credential");
	expect(account?.accountId).toBe("test-user-id");
	expect(
		await verifyPassword({
			password: "ploy-local-password",
			hash: String(account?.password),
		}),
	).toBe(true);
	expect(fixture.rows.has("repository")).toBe(false);
	expect(fixture.rows.get("user")?.emailVerified).toBe(true);
	expect(fixture.rows.get("userOrganization")?.role).toBe("owner");
});
