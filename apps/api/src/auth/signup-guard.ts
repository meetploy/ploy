import { db, InvitationStatus } from "@meetploy/db";
import { logger } from "@meetploy/logger";
import {
	emailAddressDomain,
	SIGNUP_EMAIL_RESTRICTION_MESSAGES,
	SIGNUP_IP_BLOCKED_MESSAGE,
	signupEmailRestriction,
} from "@meetploy/shared";
import {
	cachedBlockedEmailDomains,
	cachedMailDomainVerdict,
	checkIpAbuse,
	describeAbuseReport,
	isAbusiveReport,
	isDisposableDomain,
} from "@meetploy/tools/signup-screening";

import type {
	AbuseIpReport,
	MailDomainVerdict,
} from "@meetploy/tools/signup-screening";

export type SignupBlockReason =
	| "plus_address_not_allowed"
	| "email_domain_blocked"
	| "email_domain_disposable"
	| "email_domain_no_mail"
	| "email_mail_host_disposable"
	| "ip_abusive";

export interface SignupBlock {
	status: 400 | 403;
	reason: SignupBlockReason;
	error: string;
	message: string;
}

export interface SignupGuardDeps {
	blockedDomains: () => Promise<readonly string[]>;
	hasPendingInvitation: (email: string) => Promise<boolean>;
	mailDomainVerdict: (
		domain: string,
		blockedDomains: readonly string[],
	) => Promise<MailDomainVerdict>;
	checkIpAbuse: (ip: string | null) => Promise<AbuseIpReport | null>;
}

const NO_MAIL_MESSAGE =
	"This email domain can't receive email. Use a different email address.";

/** Whether the address has a pending invitation to an organization. */
export async function hasPendingOrganizationInvitation(
	email: string,
): Promise<boolean> {
	const pendingInvitation = await db.query.organizationInvitation.findFirst({
		where: {
			// Invitation emails are stored lowercased
			email: email.trim().toLowerCase(),
			status: InvitationStatus.PENDING,
		},
		columns: { id: true },
	});

	return pendingInvitation !== undefined;
}

const defaultDeps: SignupGuardDeps = {
	blockedDomains: cachedBlockedEmailDomains,
	hasPendingInvitation: hasPendingOrganizationInvitation,
	mailDomainVerdict: cachedMailDomainVerdict,
	checkIpAbuse,
};

function blockForEmail(email: string, blockedDomains: readonly string[]) {
	const restriction = signupEmailRestriction(email, {
		allowPlusAddresses: false,
		blockDisposableEmails: true,
		blockedDomains,
	});
	if (restriction) {
		return {
			reason: restriction,
			message: SIGNUP_EMAIL_RESTRICTION_MESSAGES[restriction],
		};
	}
	const domain = emailAddressDomain(email);
	if (domain && isDisposableDomain(domain)) {
		return {
			reason: "email_domain_disposable" as const,
			message: SIGNUP_EMAIL_RESTRICTION_MESSAGES.email_domain_blocked,
		};
	}
	return null;
}

/**
 * Why a hosted dashboard sign-up must be refused, or null to let it through.
 * Checked in order of cost: the email rules, the domain's mail servers, then
 * the client IP's AbuseIPDB reputation. An address with a pending organization
 * invitation skips every check, since an existing member vouched for it.
 * Every lookup fails open.
 */
export async function checkSignupAllowed(
	input: { email: string | undefined; ip: string | null },
	deps: SignupGuardDeps = defaultDeps,
): Promise<SignupBlock | null> {
	const email = input.email?.trim().toLowerCase();
	if (!email) {
		return null;
	}
	const domain = emailAddressDomain(email);

	let invited: boolean | undefined;
	const isInvited = async () => {
		invited ??= await deps.hasPendingInvitation(email).catch((error) => {
			logger.warn("Signup invitation lookup failed", { error });
			return false;
		});
		return invited;
	};
	const refuse = async (
		block: SignupBlock,
		details: Record<string, unknown> = {},
	): Promise<SignupBlock | null> => {
		if (await isInvited()) {
			return null;
		}
		logger.warn("Signup refused", {
			reason: block.reason,
			domain,
			ip: input.ip,
			...details,
		});
		return block;
	};

	const blockedDomains = await deps.blockedDomains().catch((error) => {
		logger.warn("Blocked email domains lookup failed", { error });
		return [] as readonly string[];
	});

	const emailBlock = blockForEmail(email, blockedDomains);
	if (emailBlock) {
		return await refuse({
			status: 400,
			error: "invalid_email",
			...emailBlock,
		});
	}

	if (domain) {
		const verdict = await deps
			.mailDomainVerdict(domain, blockedDomains)
			.catch(() => "ok" as const);
		if (verdict === "no_mail") {
			return await refuse({
				status: 400,
				error: "invalid_email",
				reason: "email_domain_no_mail",
				message: NO_MAIL_MESSAGE,
			});
		}
		if (verdict === "disposable_mail_host") {
			return await refuse({
				status: 400,
				error: "invalid_email",
				reason: "email_mail_host_disposable",
				message: SIGNUP_EMAIL_RESTRICTION_MESSAGES.email_domain_blocked,
			});
		}
	}

	const report = await deps.checkIpAbuse(input.ip).catch(() => null);
	if (isAbusiveReport(report)) {
		return await refuse(
			{
				status: 403,
				error: "signup_not_available",
				reason: "ip_abusive",
				message: SIGNUP_IP_BLOCKED_MESSAGE,
			},
			{ abuse: describeAbuseReport(report) },
		);
	}

	return null;
}
