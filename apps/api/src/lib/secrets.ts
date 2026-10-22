import { randomBytes } from "node:crypto";

const productionSecretNames = ["AUTH_SECRET", "GITHUB_WEBHOOK_SECRET"] as const;

type ProductionSecretName = (typeof productionSecretNames)[number];

function readSecret(name: ProductionSecretName): string | undefined {
	const value = process.env[name];
	return value?.trim() ? value : undefined;
}

function getSecret(name: ProductionSecretName): string {
	return readSecret(name) ?? randomBytes(32).toString("hex");
}

export function validateProductionSecrets(): void {
	if (process.env.NODE_ENV !== "production") {
		return;
	}

	const missingSecrets = productionSecretNames.filter(
		(name) => !readSecret(name),
	);

	if (missingSecrets.length > 0) {
		throw new Error(`${missingSecrets.join(", ")} must be set in production`);
	}
}

export const authSecret = getSecret("AUTH_SECRET");
export const githubWebhookSecret = getSecret("GITHUB_WEBHOOK_SECRET");
