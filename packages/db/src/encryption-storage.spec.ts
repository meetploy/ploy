import { randomBytes } from "node:crypto";

import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, test } from "vitest";

import { db, pool } from "./db.js";
import { encryptStoredSecrets } from "./encrypt-stored-secrets.js";
import { tables } from "./index.js";
import { EnvironmentVariableKind } from "./schema.js";

const organizationId = "encryption-storage-org";
const userId = "encryption-storage-user";
const projectId = "encryption-storage-project";
const databaseId = "encryption-storage-db";
const accountId = "encryption-storage-account";
const environmentVariableId = "encryption-storage-env";
const authBindingId = "encryption-storage-auth";
const originalEncryptionKey = process.env.ENCRYPTION_KEY;

async function cleanup(): Promise<void> {
	await pool.query('DELETE FROM "project_auth_binding" WHERE id = $1', [
		authBindingId,
	]);
	await pool.query('DELETE FROM "environment_variable" WHERE id = $1', [
		environmentVariableId,
	]);
	await pool.query('DELETE FROM "account" WHERE id = $1', [accountId]);
	await pool.query('DELETE FROM "database" WHERE id = $1', [databaseId]);
	await pool.query('DELETE FROM "project" WHERE id = $1', [projectId]);
	await pool.query('DELETE FROM "user" WHERE id = $1', [userId]);
	await pool.query('DELETE FROM "organization" WHERE id = $1', [
		organizationId,
	]);
}

beforeAll(async () => {
	process.env.ENCRYPTION_KEY = randomBytes(32).toString("base64");
	await cleanup();
	await db.insert(tables.organization).values({
		id: organizationId,
		name: "Encryption storage test",
	});
	await db.insert(tables.user).values({
		id: userId,
		email: "encryption-storage@example.test",
	});
	await db.insert(tables.project).values({
		id: projectId,
		name: "Encryption storage project",
		organizationId,
		deploymentUrl: "encryption-storage.example.test",
	});
	await db.insert(tables.database).values({
		id: databaseId,
		name: "Encryption storage database",
		organizationId,
	});
});

afterAll(async () => {
	await cleanup();
	if (originalEncryptionKey === undefined) {
		delete process.env.ENCRYPTION_KEY;
	} else {
		process.env.ENCRYPTION_KEY = originalEncryptionKey;
	}
});

describe("encrypted database columns", () => {
	test("backfills legacy plaintext in every secret column", async () => {
		const client = await pool.connect();
		try {
			await client.query("BEGIN");
			await client.query(
				'CREATE TEMP TABLE "account" (id text PRIMARY KEY, access_token text, refresh_token text, id_token text) ON COMMIT DROP',
			);
			await client.query(
				'CREATE TEMP TABLE "environment_variable" (id text PRIMARY KEY, value text NOT NULL) ON COMMIT DROP',
			);
			await client.query(
				'CREATE TEMP TABLE "project_auth_binding" (id text PRIMARY KEY, jwt_secret text NOT NULL) ON COMMIT DROP',
			);
			await client.query(
				'INSERT INTO "account" (id, access_token, refresh_token, id_token) VALUES ($1, $2, $3, $4)',
				[accountId, "access", "refresh", "id"],
			);
			await client.query(
				'INSERT INTO "environment_variable" (id, value) VALUES ($1, $2)',
				[environmentVariableId, "env-value"],
			);
			await client.query(
				'INSERT INTO "project_auth_binding" (id, jwt_secret) VALUES ($1, $2)',
				[authBindingId, "jwt-secret"],
			);

			await encryptStoredSecrets(client);

			const raw = await client.query<{
				access_token: string;
				refresh_token: string;
				id_token: string;
			}>(
				'SELECT access_token, refresh_token, id_token FROM "account" WHERE id = $1',
				[accountId],
			);
			for (const value of Object.values(raw.rows[0])) {
				expect(value).toMatch(/^ploy:v1:/);
				expect(value).not.toMatch(/access|refresh/);
			}

			const rawEnvironmentVariable = await client.query<{ value: string }>(
				'SELECT value FROM "environment_variable" WHERE id = $1',
				[environmentVariableId],
			);
			expect(rawEnvironmentVariable.rows[0].value).toMatch(/^ploy:v1:/);
			expect(rawEnvironmentVariable.rows[0].value).not.toContain("env-value");

			const rawAuthBinding = await client.query<{ jwt_secret: string }>(
				'SELECT jwt_secret FROM "project_auth_binding" WHERE id = $1',
				[authBindingId],
			);
			expect(rawAuthBinding.rows[0].jwt_secret).toMatch(/^ploy:v1:/);
			expect(rawAuthBinding.rows[0].jwt_secret).not.toContain("jwt-secret");
		} finally {
			await client.query("ROLLBACK");
			client.release();
		}
	});

	test("encrypts ORM writes and transparently decrypts reads", async () => {
		await db.insert(tables.account).values({
			id: accountId,
			accountId: "github-user",
			providerId: "github",
			userId,
			accessToken: "access",
			refreshToken: "refresh",
			idToken: "id",
		});
		await db.insert(tables.environmentVariable).values({
			id: environmentVariableId,
			projectId,
			key: "SECRET",
			value: "env-value",
			kind: EnvironmentVariableKind.SECRET,
		});
		await db.insert(tables.projectAuthBinding).values({
			id: authBindingId,
			projectId,
			databaseId,
			bindingName: "AUTH",
			jwtSecret: "jwt-secret",
		});

		const [account, environmentVariable, authBinding] = await Promise.all([
			db.query.account.findFirst({ where: { id: accountId } }),
			db.query.environmentVariable.findFirst({
				where: { id: environmentVariableId },
			}),
			db.query.projectAuthBinding.findFirst({
				where: { id: authBindingId },
			}),
		]);
		expect(account?.accessToken).toBe("access");
		expect(account?.refreshToken).toBe("refresh");
		expect(account?.idToken).toBe("id");
		expect(environmentVariable?.value).toBe("env-value");
		expect(authBinding?.jwtSecret).toBe("jwt-secret");

		const rawEnvironmentVariable = await pool.query<{ value: string }>(
			'SELECT value FROM "environment_variable" WHERE id = $1',
			[environmentVariableId],
		);
		expect(rawEnvironmentVariable.rows[0].value).toMatch(/^ploy:v1:/);
		expect(rawEnvironmentVariable.rows[0].value).not.toContain("env-value");

		await db
			.update(tables.environmentVariable)
			.set({ value: "updated-env-value" })
			.where(eq(tables.environmentVariable.id, environmentVariableId));
		const updatedRawEnvironmentVariable = await pool.query<{ value: string }>(
			'SELECT value FROM "environment_variable" WHERE id = $1',
			[environmentVariableId],
		);
		expect(updatedRawEnvironmentVariable.rows[0].value).toMatch(/^ploy:v1:/);
		expect(updatedRawEnvironmentVariable.rows[0].value).not.toContain(
			"updated-env-value",
		);
		expect(
			(
				await db.query.environmentVariable.findFirst({
					where: { id: environmentVariableId },
				})
			)?.value,
		).toBe("updated-env-value");
	});
});
