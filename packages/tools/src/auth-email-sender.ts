import {
	db,
	EmailAccessStatus,
	EmailDomainKind,
	EmailDomainStatus,
	EmailPurpose,
} from "@meetploy/db";
import { EmailError, sendEmail } from "@meetploy/email";
import { logger } from "@meetploy/logger";

import type { AuthEmailSender } from "./auth/types.js";

export interface AuthEmailSenderInput {
	organizationId: string;
	projectId: string;
	projectName: string;
	emailAccessStatus: EmailAccessStatus | null;
	/** The organization's verified <org>.ploy.email domain, if any. */
	platformDomain: string | null;
	binding: {
		emailFromLocalPart: string;
		emailFromName: string | null;
		emailDomain: {
			organizationId: string;
			domain: string;
			status: EmailDomainStatus;
		} | null;
	};
}

/**
 * Sends a project's auth emails through Ploy Email, from the binding's domain
 * when it is a verified domain of the organization and from the platform
 * domain otherwise. Null while the organization may not send email.
 */
export function authEmailSender(
	input: AuthEmailSenderInput,
): AuthEmailSender | null {
	if (input.emailAccessStatus !== EmailAccessStatus.APPROVED) {
		return null;
	}
	const custom = input.binding.emailDomain;
	const domain =
		custom?.organizationId === input.organizationId &&
		custom.status === EmailDomainStatus.VERIFIED
			? custom.domain
			: input.platformDomain;
	if (!domain) {
		return null;
	}
	const name = (input.binding.emailFromName ?? input.projectName)
		.replace(/[\r\n<>]+/g, " ")
		.trim();
	const address = `${input.binding.emailFromLocalPart}@${domain}`;
	const from = name ? `${name} <${address}>` : address;
	return {
		async send(message) {
			await sendEmail({
				organizationId: input.organizationId,
				projectId: input.projectId,
				purpose: EmailPurpose.AUTH,
				from,
				to: message.to,
				subject: message.subject,
				html: message.html,
				text: message.text,
			});
		},
	};
}

/** The organization's Ploy Email access and verified ploy.email domain. */
export async function loadAuthEmailContext(organizationId: string): Promise<{
	emailAccessStatus: EmailAccessStatus | null;
	platformDomain: string | null;
}> {
	const organization = await db.query.organization.findFirst({
		where: { id: organizationId },
		columns: { id: true },
		with: {
			emailAccess: { columns: { status: true } },
			emailDomains: {
				where: {
					kind: EmailDomainKind.PLATFORM,
					status: EmailDomainStatus.VERIFIED,
				},
				columns: { domain: true },
				limit: 1,
			},
		},
	});
	return {
		emailAccessStatus: organization?.emailAccess?.status ?? null,
		platformDomain: organization?.emailDomains[0]?.domain ?? null,
	};
}

/** Logs a failed auth email; quota and policy refusals are warnings. */
export function logAuthEmailError(projectId: string) {
	return (error: unknown, kind: string) => {
		if (error instanceof EmailError) {
			logger.warn("Auth email not sent", { projectId, kind, code: error.code });
			return;
		}
		logger.error("Auth email failed", {
			projectId,
			kind,
			err: error instanceof Error ? error : new Error(String(error)),
		});
	};
}
