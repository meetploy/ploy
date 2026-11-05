import { logger } from "@meetploy/logger";

import { pool } from "./db.js";
import {
	reencryptSecret,
	secretEncryptionContexts,
	secretNeedsReencryption,
	type SecretEncryptionContext,
} from "./schema.js";

import type { Pool } from "pg";

interface StoredSecret {
	id: string;
	value: string;
}

interface StoredSecretColumn {
	context: SecretEncryptionContext;
	selectSql: string;
	updateSql: string;
}

const BATCH_SIZE = 500;

type StoredSecretDatabase = Pick<Pool, "query">;

const storedSecretColumns: StoredSecretColumn[] = [
	{
		context: secretEncryptionContexts.analyticsPersonDistinctId,
		selectSql:
			'SELECT id, distinct_id AS value FROM "product_analytics_person" WHERE id > $1 ORDER BY id LIMIT $2',
		updateSql:
			'UPDATE "product_analytics_person" SET distinct_id = $1 WHERE id = $2 AND distinct_id = $3',
	},
	{
		context: secretEncryptionContexts.analyticsPersonEmail,
		selectSql:
			'SELECT id, email AS value FROM "product_analytics_person" WHERE id > $1 AND email IS NOT NULL ORDER BY id LIMIT $2',
		updateSql:
			'UPDATE "product_analytics_person" SET email = $1 WHERE id = $2 AND email = $3',
	},
	{
		context: secretEncryptionContexts.analyticsPersonOrganization,
		selectSql:
			'SELECT id, organization_id AS value FROM "product_analytics_person" WHERE id > $1 AND organization_id IS NOT NULL ORDER BY id LIMIT $2',
		updateSql:
			'UPDATE "product_analytics_person" SET organization_id = $1 WHERE id = $2 AND organization_id = $3',
	},
	{
		context: secretEncryptionContexts.productAnalyticsPseudonymSecret,
		selectSql:
			'SELECT project_id AS id, pseudonym_secret AS value FROM "product_analytics_config" WHERE project_id > $1 ORDER BY project_id LIMIT $2',
		updateSql:
			'UPDATE "product_analytics_config" SET pseudonym_secret = $1 WHERE project_id = $2 AND pseudonym_secret = $3',
	},
	{
		context: secretEncryptionContexts.productAnalyticsRevenueSigningSecret,
		selectSql:
			'SELECT id, signing_secret AS value FROM "product_analytics_revenue_source" WHERE id > $1 ORDER BY id LIMIT $2',
		updateSql:
			'UPDATE "product_analytics_revenue_source" SET signing_secret = $1 WHERE id = $2 AND signing_secret = $3',
	},
	{
		context: secretEncryptionContexts.environmentVariableValue,
		selectSql:
			'SELECT id, value FROM "environment_variable" WHERE id > $1 ORDER BY id LIMIT $2',
		updateSql:
			'UPDATE "environment_variable" SET value = $1 WHERE id = $2 AND value = $3',
	},
	{
		context: secretEncryptionContexts.projectAuthJwtSecret,
		selectSql:
			'SELECT id, jwt_secret AS value FROM "project_auth_binding" WHERE id > $1 ORDER BY id LIMIT $2',
		updateSql:
			'UPDATE "project_auth_binding" SET jwt_secret = $1 WHERE id = $2 AND jwt_secret = $3',
	},
	{
		context: secretEncryptionContexts.projectAuthProviderClientSecret,
		selectSql:
			'SELECT id, client_secret AS value FROM "project_auth_provider" WHERE id > $1 ORDER BY id LIMIT $2',
		updateSql:
			'UPDATE "project_auth_provider" SET client_secret = $1 WHERE id = $2 AND client_secret = $3',
	},
	{
		context: secretEncryptionContexts.accountAccessToken,
		selectSql:
			'SELECT id, access_token AS value FROM "account" WHERE id > $1 AND access_token IS NOT NULL ORDER BY id LIMIT $2',
		updateSql:
			'UPDATE "account" SET access_token = $1 WHERE id = $2 AND access_token = $3',
	},
	{
		context: secretEncryptionContexts.accountRefreshToken,
		selectSql:
			'SELECT id, refresh_token AS value FROM "account" WHERE id > $1 AND refresh_token IS NOT NULL ORDER BY id LIMIT $2',
		updateSql:
			'UPDATE "account" SET refresh_token = $1 WHERE id = $2 AND refresh_token = $3',
	},
	{
		context: secretEncryptionContexts.accountIdToken,
		selectSql:
			'SELECT id, id_token AS value FROM "account" WHERE id > $1 AND id_token IS NOT NULL ORDER BY id LIMIT $2',
		updateSql:
			'UPDATE "account" SET id_token = $1 WHERE id = $2 AND id_token = $3',
	},
];

async function encryptColumn(
	column: StoredSecretColumn,
	database: StoredSecretDatabase,
): Promise<number> {
	let lastId = "";
	let encrypted = 0;

	while (true) {
		const result = await database.query<StoredSecret>(column.selectSql, [
			lastId,
			BATCH_SIZE,
		]);
		if (result.rows.length === 0) {
			return encrypted;
		}

		for (const row of result.rows) {
			lastId = row.id;
			if (!secretNeedsReencryption(row.value)) {
				continue;
			}

			const ciphertext = reencryptSecret(row.value, column.context);
			const update = await database.query(column.updateSql, [
				ciphertext,
				row.id,
				row.value,
			]);
			encrypted += update.rowCount ?? 0;
		}

		if (result.rows.length < BATCH_SIZE) {
			return encrypted;
		}
	}
}

export async function encryptStoredSecrets(
	database: StoredSecretDatabase = pool,
): Promise<void> {
	let encrypted = 0;
	for (const column of storedSecretColumns) {
		encrypted += await encryptColumn(column, database);
	}

	logger.info("Stored secret encryption complete", { encrypted });
}
