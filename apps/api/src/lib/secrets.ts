import { randomBytes } from "node:crypto";

const productionSecretNames = ["AUTH_SECRET", "GITHUB_WEBHOOK_SECRET"] as const;

type ProductionSecretName = (typeof productionSecretNames)[number];

// Sample values shipped in the installer, `.env` examples and docs. Anyone can
// read them, so a server started with one can have its sessions forged.
const PLACEHOLDER_SECRETS = new Set([
	"change_me_to_a_secure_random_string",
	"generate_a_secure_random_auth_secret",
	"your-secret-key-here",
	"your_github_webhook_secret",
	"your-webhook-secret",
	"your-webhook-secret-here",
]);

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

	const placeholderSecrets = productionSecretNames.filter((name) =>
		PLACEHOLDER_SECRETS.has(readSecret(name)?.trim().toLowerCase() ?? ""),
	);

	if (placeholderSecrets.length > 0) {
		throw new Error(
			`${placeholderSecrets.join(", ")} still use a sample value; set them to a random secret, e.g. \`openssl rand -hex 32\``,
		);
	}
}

export const authSecret = getSecret("AUTH_SECRET");
export const githubWebhookSecret = getSecret("GITHUB_WEBHOOK_SECRET");
