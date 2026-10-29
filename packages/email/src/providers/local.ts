import { randomUUID } from "node:crypto";

import nodemailer from "nodemailer";

import { logger } from "@meetploy/logger";

import type {
	EmailProvider,
	OutgoingEmail,
	OutgoingRawEmail,
} from "@/providers/types.js";

/**
 * Providers without domain verification: any domain is accepted as soon as it
 * is added, and no DNS records are required.
 */
function unverifiedDomains(): Pick<
	EmailProvider,
	| "verifiesDomains"
	| "ensureTenant"
	| "createDomainIdentity"
	| "getDomainIdentityStatus"
	| "deleteDomainIdentity"
> {
	return {
		verifiesDomains: false,
		ensureTenant: async () => {},
		createDomainIdentity: async () => ({
			dkimTokens: [],
			mailFromDomain: null,
		}),
		getDomainIdentityStatus: async () => ({
			verified: true,
			dkim: "success",
			mailFrom: null,
			error: null,
		}),
		deleteDomainIdentity: async () => {},
	};
}

/** Logs messages instead of sending them (local development and tests). */
export function createLogProvider(): EmailProvider {
	return {
		name: "log",
		...unverifiedDomains(),
		async send(email: OutgoingEmail) {
			logger.info("Email not sent (EMAIL_PROVIDER=log)", {
				from: email.from,
				to: email.to,
				cc: email.cc,
				bcc: email.bcc,
				subject: email.subject,
				text: email.text,
			});
			return { messageId: `log-${randomUUID()}` };
		},
		async sendRaw(email: OutgoingRawEmail) {
			logger.info("Raw email not sent (EMAIL_PROVIDER=log)", {
				from: email.from,
				to: email.to,
				size: email.raw.byteLength,
			});
			return { messageId: `log-${randomUUID()}` };
		},
	};
}

/** Plain SMTP for self-hosted installations, configured with SMTP_*. */
export function createSmtpProvider(): EmailProvider {
	const port = Number(process.env.SMTP_PORT ?? "587");
	const transport = nodemailer.createTransport({
		host: process.env.SMTP_HOST,
		port,
		secure: port === 465,
		auth: process.env.SMTP_USER
			? { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS }
			: undefined,
	});

	return {
		name: "smtp",
		...unverifiedDomains(),
		async send(email: OutgoingEmail) {
			const info = await transport.sendMail({
				from: email.from,
				to: email.to,
				cc: email.cc,
				bcc: email.bcc,
				replyTo: email.replyTo,
				subject: email.subject,
				html: email.html || undefined,
				text: email.text || undefined,
				headers: email.headers,
			});
			return { messageId: info.messageId };
		},
		async sendRaw(email: OutgoingRawEmail) {
			const info = await transport.sendMail({
				envelope: { from: email.from, to: email.to },
				raw: Buffer.from(email.raw),
			});
			return { messageId: info.messageId };
		},
	};
}
