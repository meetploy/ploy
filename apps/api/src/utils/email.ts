import { db, EmailDomainStatus, EmailPurpose } from "@meetploy/db";
import { EmailError, sendEmail as sendPloyEmail } from "@meetploy/email";
import { logger } from "@meetploy/logger";
import { parseMailbox } from "@meetploy/shared";

const uiUrl = process.env.UI_URL ?? "http://localhost:3002";

function platformFrom(): string {
	return process.env.PLATFORM_EMAIL_FROM ?? "Ploy <contact@meetploy.com>";
}

interface SendEmailOptions {
	to: string;
	subject: string;
	html: string;
	text: string;
}

export type PlatformEmailResult = "sent" | "unconfigured" | "failed";

/** The organization that owns the platform sender's verified Ploy Email domain. */
async function platformSenderOrganization(
	from: string,
): Promise<string | null> {
	const domain = parseMailbox(from)?.domain;
	if (!domain) {
		return null;
	}
	const row = await db.query.emailDomain.findFirst({
		where: {
			domain: { eq: domain.toLowerCase() },
			status: EmailDomainStatus.VERIFIED,
		},
		columns: { organizationId: true },
	});
	return row?.organizationId ?? null;
}

/** Sends a Ploy account email through Ploy Email from `PLATFORM_EMAIL_FROM`. */
export async function deliverPlatformEmail({
	to,
	subject,
	html,
	text,
}: SendEmailOptions): Promise<PlatformEmailResult> {
	const from = platformFrom();
	const organizationId = await platformSenderOrganization(from);
	if (!organizationId) {
		logger.warn(
			"Platform email sender has no verified Ploy Email domain, email not sent",
			{ from, subject },
		);
		return "unconfigured";
	}

	try {
		await sendPloyEmail({
			organizationId,
			projectId: null,
			purpose: EmailPurpose.AUTH,
			from,
			to,
			subject,
			html,
			text,
		});
		return "sent";
	} catch (error) {
		if (error instanceof EmailError) {
			logger.warn("Platform email not sent", { subject, code: error.code });
			return "failed";
		}
		logger.error(
			"Failed to send platform email",
			error instanceof Error ? error : new Error(String(error)),
		);
		return "failed";
	}
}

export async function sendEmail(options: SendEmailOptions): Promise<boolean> {
	return (await deliverPlatformEmail(options)) === "sent";
}

interface VerificationEmailOptions {
	email: string;
	url: string;
}

export async function sendVerificationEmail({
	email,
	url,
}: VerificationEmailOptions): Promise<PlatformEmailResult> {
	const html = `
		<h1>Welcome to Ploy!</h1>
		<p>Please click the link below to verify your email address:</p>
		<a href="${url}">Verify Email</a>
		<p>If you didn't create an account, you can safely ignore this email.</p>
		<p>Have feedback? Let us know by replying to this email – we might also have some free credits for you!</p>
	`;
	const text = `Welcome to Ploy!

Verify your email address: ${url}

If you didn't create an account, you can safely ignore this email.

Have feedback? Let us know by replying to this email – we might also have some free credits for you!`;

	return await deliverPlatformEmail({
		to: email,
		subject: "Verify your email address",
		html,
		text,
	});
}

interface OrganizationInvitationEmailOptions {
	email: string;
	inviterName: string;
	organizationName: string;
	role: string;
	token: string;
}

export async function sendOrganizationInvitation({
	email,
	inviterName,
	organizationName,
	role,
	token,
}: OrganizationInvitationEmailOptions) {
	const inviteUrl = `${uiUrl}/join/${token}`;
	const roleDisplay = role.charAt(0).toUpperCase() + role.slice(1);

	const html = `
		<div style="font-family: sans-serif; max-width: 600px; margin: 0 auto;">
			<h1 style="color: #333;">You're invited!</h1>
			<p style="color: #555; font-size: 16px;">
				<strong>${inviterName}</strong> has invited you to join <strong>${organizationName}</strong> as a <strong>${roleDisplay}</strong>.
			</p>
			<p style="color: #555; font-size: 16px;">
				Click the button below to accept this invitation:
			</p>
			<div style="margin: 30px 0;">
				<a href="${inviteUrl}" style="background-color: #000; color: #fff; padding: 12px 24px; text-decoration: none; border-radius: 6px; display: inline-block;">
					Accept Invitation
				</a>
			</div>
			<p style="color: #888; font-size: 14px;">
				This invitation expires in 1 year.
			</p>
			<p style="color: #888; font-size: 14px;">
				If you don't have an account, you'll be able to create one when accepting.
			</p>
			<hr style="border: none; border-top: 1px solid #eee; margin: 30px 0;" />
			<p style="color: #888; font-size: 12px;">
				If you didn't expect this invitation, you can safely ignore this email.
			</p>
		</div>
	`;

	const text = `${inviterName} has invited you to join ${organizationName} as a ${roleDisplay} on Ploy.

Accept the invitation: ${inviteUrl}

This invitation expires in 1 year. If you don't have an account, you'll be able to create one when accepting.

If you didn't expect this invitation, you can safely ignore this email.`;

	const sent = await sendEmail({
		to: email,
		subject: `You've been invited to join ${organizationName} on Ploy`,
		html,
		text,
	});

	if (!sent) {
		logger.info("Organization invitation email would be sent", {
			email,
			inviteUrl,
			organizationName,
		});
	}

	return sent;
}

interface PasswordResetEmailOptions {
	email: string;
	token: string;
}

export async function sendPasswordReset({
	email,
	token,
}: PasswordResetEmailOptions) {
	const resetUrl = `${uiUrl}/reset-password?token=${token}`;

	const html = `
		<div style="font-family: sans-serif; max-width: 600px; margin: 0 auto;">
			<h1 style="color: #333;">Reset your password</h1>
			<p style="color: #555; font-size: 16px;">
				You requested to reset your password for your Ploy account.
			</p>
			<div style="margin: 30px 0;">
				<a href="${resetUrl}" style="background-color: #000; color: #fff; padding: 12px 24px; text-decoration: none; border-radius: 6px; display: inline-block;">
					Reset Password
				</a>
			</div>
			<p style="color: #888; font-size: 14px;">
				This link expires in 1 hour.
			</p>
			<hr style="border: none; border-top: 1px solid #eee; margin: 30px 0;" />
			<p style="color: #888; font-size: 12px;">
				If you didn't request this, you can safely ignore this email.
			</p>
		</div>
	`;

	const text = `You requested to reset your password for your Ploy account.

Reset your password: ${resetUrl}

This link expires in 1 hour. If you didn't request this, you can safely ignore this email.`;

	const sent = await sendEmail({
		to: email,
		subject: "Reset your Ploy password",
		html,
		text,
	});

	if (!sent) {
		logger.info("Password reset email would be sent", {
			email,
			resetUrl,
		});
	}

	return sent;
}
