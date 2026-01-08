import nodemailer from "nodemailer";

import { logger } from "@meetploy/logger";

const smtpHost = process.env.SMTP_HOST;
const smtpPort = parseInt(process.env.SMTP_PORT || "587", 10);
const smtpUser = process.env.SMTP_USER;
const smtpPass = process.env.SMTP_PASS;
const smtpFromEmail =
	process.env.SMTP_FROM_EMAIL || "contact@email.meetploy.com";
const replyToEmail = process.env.SMTP_REPLY_TO_EMAIL || "contact@meetploy.com";
const uiUrl = process.env.UI_URL || "http://localhost:3002";

function getTransporter() {
	if (!smtpHost || !smtpUser || !smtpPass) {
		return null;
	}

	return nodemailer.createTransport({
		host: smtpHost,
		port: smtpPort,
		secure: smtpPort === 465,
		auth: {
			user: smtpUser,
			pass: smtpPass,
		},
	});
}

interface SendEmailOptions {
	to: string;
	subject: string;
	html: string;
}

export async function sendEmail({ to, subject, html }: SendEmailOptions) {
	const transporter = getTransporter();

	if (!transporter) {
		logger.warn("SMTP not configured, email not sent", { to, subject });
		return false;
	}

	try {
		await transporter.sendMail({
			from: smtpFromEmail,
			replyTo: replyToEmail,
			to,
			subject,
			html,
		});
		return true;
	} catch (error) {
		logger.error(
			"Failed to send email",
			error instanceof Error ? error : new Error(String(error)),
		);
		return false;
	}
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

	const sent = await sendEmail({
		to: email,
		subject: `You've been invited to join ${organizationName} on Ploy`,
		html,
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

	const sent = await sendEmail({
		to: email,
		subject: "Reset your Ploy password",
		html,
	});

	if (!sent) {
		logger.info("Password reset email would be sent", {
			email,
			resetUrl,
		});
	}

	return sent;
}
