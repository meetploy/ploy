import { emailProviderName } from "@/config.js";
import { createLogProvider, createSmtpProvider } from "@/providers/local.js";
import { createSesProvider } from "@/providers/ses.js";

import type { EmailProvider } from "@/providers/types.js";

let provider: EmailProvider | null = null;

/** The configured provider, created once so its client and connections are reused. */
export function emailProvider(): EmailProvider {
	if (!provider) {
		const name = emailProviderName();
		provider =
			name === "ses"
				? createSesProvider()
				: name === "smtp"
					? createSmtpProvider()
					: createLogProvider();
	}
	return provider;
}

/** Replace the provider, for tests. */
export function setEmailProvider(next: EmailProvider | null): void {
	provider = next;
}
