import { randomBytes } from "node:crypto";

import { afterEach, describe, expect, it, vi } from "vitest";

import { pool } from "./db.js";
import { encryptStoredSecrets } from "./encrypt-stored-secrets.js";
import {
	decryptSecret,
	encryptSecret,
	secretEncryptionContexts,
} from "./schema.js";

const originalKey = process.env.ENCRYPTION_KEY;
afterEach(() => {
	vi.restoreAllMocks();
	if (originalKey === undefined) {
		delete process.env.ENCRYPTION_KEY;
	} else {
		process.env.ENCRYPTION_KEY = originalKey;
	}
});

describe("identified-user encryption lifecycle", () => {
	it("binds each personal-data field to its own encryption context", () => {
		process.env.ENCRYPTION_KEY = randomBytes(32).toString("base64");
		const contexts = [
			secretEncryptionContexts.analyticsPersonDistinctId,
			secretEncryptionContexts.analyticsPersonEmail,
			secretEncryptionContexts.analyticsPersonOrganization,
		];
		for (const context of contexts) {
			const ciphertext = encryptSecret("synthetic@example.invalid", context);
			expect(ciphertext).not.toContain("synthetic");
			expect(decryptSecret(ciphertext, context)).toBe(
				"synthetic@example.invalid",
			);
			for (const other of contexts.filter((value) => value !== context)) {
				expect(() => decryptSecret(ciphertext, other)).toThrow();
			}
		}
	});
	it("includes all profile fields in bounded key-rotation scans and skips null optional traits", async () => {
		const query = vi.spyOn(pool, "query").mockImplementation((async () => ({
			rows: [],
			rowCount: 0,
			command: "SELECT",
			oid: 0,
			fields: [],
		})) as unknown as typeof pool.query);
		await encryptStoredSecrets();
		const statements = query.mock.calls
			.map((call) => String(call[0]))
			.filter((value) => value.includes('"product_analytics_person"'));
		expect(statements).toHaveLength(3);
		expect(
			statements.every(
				(value) =>
					value.includes("id > $1 ORDER BY id LIMIT $2") ||
					value.includes("IS NOT NULL ORDER BY id LIMIT $2"),
			),
		).toBe(true);
		expect(
			statements.find((value) => value.includes("email AS value")),
		).toContain("email IS NOT NULL");
		expect(
			statements.find((value) => value.includes("organization_id AS value")),
		).toContain("organization_id IS NOT NULL");
	});
});
