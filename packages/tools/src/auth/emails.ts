import { escapeHtml } from "./hosted-pages.js";
import {
	EMAIL_VERIFICATION_TTL_SECONDS,
	MAGIC_LINK_TTL_SECONDS,
	PASSWORD_RESET_TTL_SECONDS,
} from "./tokens.js";

import type { AuthEmailMessage } from "./types.js";

interface EmailContent {
	appName: string;
	to: string;
	subject: string;
	heading: string;
	paragraphs: string[];
	action?: { label: string; url: string };
	footer: string;
}

function hours(seconds: number): string {
	const value = Math.round(seconds / 3600);
	return value === 1 ? "1 hour" : `${value} hours`;
}

function minutes(seconds: number): string {
	const value = Math.round(seconds / 60);
	return value === 1 ? "1 minute" : `${value} minutes`;
}

/** Removes characters that could break out of a header or a text line. */
function singleLine(value: string): string {
	return value.replace(/[\r\n\t]+/g, " ").trim();
}

function render(content: EmailContent): AuthEmailMessage {
	const appName = singleLine(content.appName) || "your app";
	const action = content.action;
	const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(content.subject)}</title>
</head>
<body style="margin:0;padding:24px;background:#f9fafb;color:#111827;font-family:ui-sans-serif,system-ui,-apple-system,'Segoe UI',sans-serif;font-size:14px;line-height:1.5">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td align="center">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:480px;background:#ffffff;border:1px solid #e5e7eb;border-radius:12px">
<tr><td style="padding:32px">
<p style="margin:0 0 16px;color:#6b7280">${escapeHtml(appName)}</p>
<h1 style="margin:0 0 16px;font-size:20px">${escapeHtml(content.heading)}</h1>
${content.paragraphs.map((p) => `<p style="margin:0 0 16px">${escapeHtml(p)}</p>`).join("\n")}
${
	action
		? `<p style="margin:24px 0"><a href="${escapeHtml(action.url)}" style="display:inline-block;padding:10px 18px;background:#2e2e2e;color:#ffffff;border-radius:8px;text-decoration:none;font-weight:500">${escapeHtml(action.label)}</a></p>
<p style="margin:0 0 16px;color:#6b7280;font-size:12px">Or paste this link into your browser:<br><a href="${escapeHtml(action.url)}" style="color:#6b7280;word-break:break-all">${escapeHtml(action.url)}</a></p>`
		: ""
}
<p style="margin:24px 0 0;padding-top:16px;border-top:1px solid #e5e7eb;color:#6b7280;font-size:12px">${escapeHtml(content.footer)}</p>
</td></tr>
</table>
</td></tr></table>
</body>
</html>`;
	const text = [
		content.heading,
		"",
		...content.paragraphs.flatMap((p) => [p, ""]),
		...(action ? [`${action.label}: ${action.url}`, ""] : []),
		content.footer,
		"",
		`— ${appName}`,
	].join("\n");
	return {
		to: content.to,
		subject: singleLine(content.subject),
		html,
		text,
	};
}

export function verifyEmailMessage(input: {
	appName: string;
	to: string;
	url: string;
}): AuthEmailMessage {
	return render({
		appName: input.appName,
		to: input.to,
		subject: `Verify your email for ${singleLine(input.appName)}`,
		heading: "Verify your email address",
		paragraphs: [
			`Confirm that ${input.to} is your email address to finish setting up your ${singleLine(input.appName)} account.`,
		],
		action: { label: "Verify email", url: input.url },
		footer: `This link expires in ${hours(EMAIL_VERIFICATION_TTL_SECONDS)}. If you did not create an account, you can ignore this email.`,
	});
}

export function resetPasswordMessage(input: {
	appName: string;
	to: string;
	url: string;
}): AuthEmailMessage {
	return render({
		appName: input.appName,
		to: input.to,
		subject: `Reset your ${singleLine(input.appName)} password`,
		heading: "Reset your password",
		paragraphs: [
			`Someone asked to reset the password for ${input.to}. Choose a new password with the link below.`,
		],
		action: { label: "Reset password", url: input.url },
		footer: `This link expires in ${hours(PASSWORD_RESET_TTL_SECONDS)} and works once. If you did not ask for a reset, ignore this email; your password stays the same.`,
	});
}

export function magicLinkMessage(input: {
	appName: string;
	to: string;
	url: string;
	/** The link creates the account on first use. */
	newAccount?: boolean;
}): AuthEmailMessage {
	const appName = singleLine(input.appName);
	return render({
		appName: input.appName,
		to: input.to,
		subject: input.newAccount
			? `Finish signing up for ${appName}`
			: `Your sign-in link for ${appName}`,
		heading: input.newAccount ? "Finish signing up" : `Sign in to ${appName}`,
		paragraphs: [
			input.newAccount
				? `Use the link below to create your ${appName} account for ${input.to}.`
				: `Use the link below to sign in to ${appName} as ${input.to}.`,
		],
		action: {
			label: input.newAccount ? "Create account" : "Sign in",
			url: input.url,
		},
		footer: `This link expires in ${minutes(MAGIC_LINK_TTL_SECONDS)} and works once. If you did not request this, you can ignore this email.`,
	});
}

/**
 * Security notice after a password change. `reset` came from a reset link and
 * signed out every device; `changed` and `set` came from the signed-in user,
 * whose current device stays signed in.
 */
export function passwordChangedMessage(input: {
	appName: string;
	to: string;
	kind?: "reset" | "changed" | "set";
}): AuthEmailMessage {
	const appName = singleLine(input.appName);
	const kind = input.kind ?? "reset";
	return render({
		appName: input.appName,
		to: input.to,
		subject:
			kind === "set"
				? `A password was added to your ${appName} account`
				: `Your ${appName} password was changed`,
		heading:
			kind === "set" ? "A password was added" : "Your password was changed",
		paragraphs: [
			kind === "reset"
				? `The password for ${input.to} was just changed and every device was signed out.`
				: kind === "set"
					? `A password was just set for ${input.to}. You can now sign in with it. Every other device was signed out.`
					: `The password for ${input.to} was just changed. Every other device was signed out.`,
		],
		footer:
			"If this was not you, reset your password right away and review your account.",
	});
}
