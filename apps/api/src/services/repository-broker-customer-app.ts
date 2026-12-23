import { z } from "zod";

import { logger } from "@meetploy/logger";

import { brokerId } from "./repository-broker-policy.js";

const secretReference = z.string().regex(/^REPOSITORY_BROKER_APP_[A-Z0-9_]+$/);
const customerAppConfig = z
	.object({
		projectId: brokerId,
		/** Shown to the customer, e.g. "Suneiro Cloud". */
		name: z.string().trim().min(1).max(80),
		/** Identity namespace of the project's own accounts; never Ploy's own origin. */
		issuer: z
			.string()
			.url()
			.refine((value) => {
				const url = new URL(value);
				return url.protocol === "https:" && url.origin === value;
			}, "issuer must be an HTTPS origin"),
		/**
		 * The service's own page where the signed-in customer confirms a connection.
		 * Browsers are only ever sent to this address, never to one from a request.
		 */
		confirmUrl: z
			.string()
			.url()
			.refine((value) => {
				const url = new URL(value);
				return `${url.origin}${url.pathname}` === value;
			}, "confirmUrl must be an address without query or fragment")
			.optional(),
		appId: z.string().regex(/^[1-9][0-9]{0,15}$/),
		slug: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/),
		clientId: z.string().regex(/^[A-Za-z0-9._-]{8,64}$/),
		/** Names of environment variables, never the secrets themselves. */
		privateKeyEnv: secretReference,
		clientSecretEnv: secretReference,
		webhookSecretEnv: secretReference,
	})
	.strict();
export type CustomerApp = z.infer<typeof customerAppConfig> & {
	confirmUrl: string;
	privateKey: string;
	clientSecret: string;
	webhookSecret: string;
};

function resolve(projectId: string): CustomerApp | string {
	let apps: z.infer<typeof customerAppConfig>[];
	try {
		apps = customerAppConfig
			.array()
			.parse(JSON.parse(process.env.REPOSITORY_BROKER_CUSTOMER_APPS ?? "[]"));
	} catch {
		return "REPOSITORY_BROKER_CUSTOMER_APPS is not a valid list of apps";
	}
	const matches = apps.filter((app) => app.projectId === projectId);
	if (matches.length !== 1) {
		return "the project does not have exactly one GitHub App";
	}
	const [app] = matches;
	// The platform's own App asks for far more than this flow may use.
	if (
		app.appId === process.env.GITHUB_APP_ID?.trim() ||
		app.slug === process.env.GITHUB_APP_NAME?.trim()
	) {
		return "the platform's own GitHub App cannot be used for customers";
	}
	if (
		app.issuer ===
		new URL(process.env.API_URL || "http://localhost:4002").origin
	) {
		return "the customer issuer must differ from the Ploy API origin";
	}
	// On the accounts' own origin, where the customer's session is.
	const { confirmUrl } = app;
	if (!confirmUrl || new URL(confirmUrl).origin !== app.issuer) {
		return "confirmUrl must be a page on the issuer's origin";
	}
	const privateKey = process.env[app.privateKeyEnv]?.trim();
	const clientSecret = process.env[app.clientSecretEnv]?.trim();
	const webhookSecret = process.env[app.webhookSecretEnv]?.trim();
	if (!privateKey || !clientSecret || !webhookSecret) {
		return "a referenced GitHub App secret is not set";
	}
	return { ...app, confirmUrl, privateKey, clientSecret, webhookSecret };
}

/** The project's own GitHub App for customer connections, or null: the feature is off. */
export function customerApp(projectId: string): CustomerApp | null {
	const app = resolve(projectId);
	return typeof app === "string" ? null : app;
}

/** Whether any customer connection can exist here; without it nothing new runs. */
export function customerAppsConfigured(): boolean {
	return !!process.env.REPOSITORY_BROKER_CUSTOMER_APPS?.trim();
}

/** Same as customerApp, but tells the operator why a configured app is not used. */
export function customerAppStatus(projectId: string): CustomerApp | null {
	const app = resolve(projectId);
	if (typeof app !== "string") {
		return app;
	}
	if (customerAppsConfigured()) {
		logger.error("Customer repository access is off", {
			projectId,
			reason: app,
		});
	}
	return null;
}
