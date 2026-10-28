import { escapeHtml } from "./hosted-pages.js";
import {
	EMAIL_CODE_TTL_SECONDS,
	EMAIL_VERIFICATION_TTL_SECONDS,
	MAGIC_LINK_TTL_SECONDS,
	PASSWORD_RESET_TTL_SECONDS,
} from "./tokens.js";

import type {
	AuthEmailKind,
	AuthEmailMessage,
	AuthEmailTemplate,
} from "./types.js";

interface EmailContent {
	appName: string;
	to: string;
	subject: string;
	heading: string;
	paragraphs: string[];
	/** One-time code, shown large above the action. */
	code?: string;
	action?: { label: string; url: string };
	footer: string;
}

/** Values for the `{{name}}` placeholders of a custom template. */
type TemplateValues = Map<string, string>;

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

/** Replaces known placeholders; unknown ones stay as written. */
export function fillPlaceholders(text: string, values: TemplateValues): string {
	return text.replace(
		/\{\{\s*([a-z_]+)\s*\}\}/g,
		(match, key: string) => values.get(key) ?? match,
	);
}

function templateValues(input: {
	appName: string;
	to: string;
	expiresIn?: string;
	link?: string;
	code?: string;
}): TemplateValues {
	const values: TemplateValues = new Map([
		["app_name", singleLine(input.appName)],
		["email", input.to],
	]);
	if (input.expiresIn) {
		values.set("expires_in", input.expiresIn);
	}
	if (input.link) {
		values.set("link", input.link);
	}
	if (input.code) {
		values.set("code", input.code);
	}
	return values;
}

function override(
	value: string | null | undefined,
	values: TemplateValues,
): string | null {
	const trimmed = value?.trim();
	return trimmed ? fillPlaceholders(trimmed, values) : null;
}

/**
 * Puts a project's wording into the default content. Overrides are plain text:
 * they are escaped when rendered, and the code, link and security footer stay.
 */
function applyTemplate(
	content: EmailContent,
	template: AuthEmailTemplate | null | undefined,
	values: TemplateValues,
): EmailContent {
	if (!template) {
		return content;
	}
	const body = override(template.body, values);
	const label = override(template.buttonLabel, values);
	return {
		...content,
		subject: override(template.subject, values) ?? content.subject,
		heading: override(template.heading, values) ?? content.heading,
		paragraphs: body
			? body
					.split(/\r?\n[ \t]*\r?\n/)
					.map((paragraph) => paragraph.trim())
					.filter(Boolean)
			: content.paragraphs,
		action:
			content.action && label
				? { ...content.action, label: singleLine(label) }
				: content.action,
	};
}

function render(content: EmailContent): AuthEmailMessage {
	const appName = singleLine(content.appName) || "your app";
	const action = content.action;
	const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(singleLine(content.subject))}</title>
</head>
<body style="margin:0;padding:24px;background:#f9fafb;color:#111827;font-family:ui-sans-serif,system-ui,-apple-system,'Segoe UI',sans-serif;font-size:14px;line-height:1.5">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td align="center">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:480px;background:#ffffff;border:1px solid #e5e7eb;border-radius:12px">
<tr><td style="padding:32px">
<p style="margin:0 0 16px;color:#6b7280">${escapeHtml(appName)}</p>
<h1 style="margin:0 0 16px;font-size:20px">${escapeHtml(content.heading)}</h1>
${content.paragraphs.map((p) => `<p style="margin:0 0 16px">${escapeHtml(p).replace(/\r?\n/g, "<br>")}</p>`).join("\n")}
${
	content.code
		? `<p style="margin:24px 0;padding:16px;background:#f3f4f6;border-radius:8px;text-align:center;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:32px;font-weight:600;letter-spacing:8px">${escapeHtml(content.code)}</p>`
		: ""
}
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
		...(content.code ? [`Your code: ${content.code}`, ""] : []),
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
	template?: AuthEmailTemplate | null;
}): AuthEmailMessage {
	const expiresIn = hours(EMAIL_VERIFICATION_TTL_SECONDS);
	return render(
		applyTemplate(
			{
				appName: input.appName,
				to: input.to,
				subject: `Verify your email for ${singleLine(input.appName)}`,
				heading: "Verify your email address",
				paragraphs: [
					`Confirm that ${input.to} is your email address to finish setting up your ${singleLine(input.appName)} account.`,
				],
				action: { label: "Verify email", url: input.url },
				footer: `This link expires in ${expiresIn}. If you did not create an account, you can ignore this email.`,
			},
			input.template,
			templateValues({ ...input, link: input.url, expiresIn }),
		),
	);
}

export function resetPasswordMessage(input: {
	appName: string;
	to: string;
	url: string;
	template?: AuthEmailTemplate | null;
}): AuthEmailMessage {
	const expiresIn = hours(PASSWORD_RESET_TTL_SECONDS);
	return render(
		applyTemplate(
			{
				appName: input.appName,
				to: input.to,
				subject: `Reset your ${singleLine(input.appName)} password`,
				heading: "Reset your password",
				paragraphs: [
					`Someone asked to reset the password for ${input.to}. Choose a new password with the link below.`,
				],
				action: { label: "Reset password", url: input.url },
				footer: `This link expires in ${expiresIn} and works once. If you did not ask for a reset, ignore this email; your password stays the same.`,
			},
			input.template,
			templateValues({ ...input, link: input.url, expiresIn }),
		),
	);
}

export function magicLinkMessage(input: {
	appName: string;
	to: string;
	url: string;
	/** The link creates the account on first use. */
	newAccount?: boolean;
	template?: AuthEmailTemplate | null;
	ttlSeconds?: number;
}): AuthEmailMessage {
	const appName = singleLine(input.appName);
	const expiresIn = minutes(input.ttlSeconds ?? MAGIC_LINK_TTL_SECONDS);
	return render(
		applyTemplate(
			{
				appName: input.appName,
				to: input.to,
				subject: input.newAccount
					? `Finish signing up for ${appName}`
					: `Your sign-in link for ${appName}`,
				heading: input.newAccount
					? "Finish signing up"
					: `Sign in to ${appName}`,
				paragraphs: [
					input.newAccount
						? `Use the link below to create your ${appName} account for ${input.to}.`
						: `Use the link below to sign in to ${appName} as ${input.to}.`,
				],
				action: {
					label: input.newAccount ? "Create account" : "Sign in",
					url: input.url,
				},
				footer: `This link expires in ${expiresIn} and works once. If you did not request this, you can ignore this email.`,
			},
			input.template,
			templateValues({ ...input, link: input.url, expiresIn }),
		),
	);
}

/**
 * A one-time sign-in code. With `url` (sign-in links are enabled too) the same
 * email also carries the link, so either works.
 */
export function emailCodeMessage(input: {
	appName: string;
	to: string;
	code: string;
	url?: string | null;
	/** The code creates the account on first use. */
	newAccount?: boolean;
	template?: AuthEmailTemplate | null;
}): AuthEmailMessage {
	const appName = singleLine(input.appName);
	const expiresIn = minutes(EMAIL_CODE_TTL_SECONDS);
	const purpose = input.newAccount
		? `create your ${appName} account`
		: `sign in to ${appName}`;
	return render(
		applyTemplate(
			{
				appName: input.appName,
				to: input.to,
				subject: input.newAccount
					? `${input.code} is your code to finish signing up for ${appName}`
					: `${input.code} is your ${appName} sign-in code`,
				heading: input.newAccount
					? "Finish signing up"
					: `Sign in to ${appName}`,
				paragraphs: [
					input.url
						? `Enter this code to ${purpose} as ${input.to}, or use the link below.`
						: `Enter this code to ${purpose} as ${input.to}.`,
				],
				code: input.code,
				action: input.url
					? {
							label: input.newAccount ? "Create account" : "Sign in",
							url: input.url,
						}
					: undefined,
				footer: `This ${input.url ? "code and link expire" : "code expires"} in ${expiresIn} and can be used once. Never share it with anyone. If you did not request this, you can ignore this email.`,
			},
			input.template,
			templateValues({
				...input,
				link: input.url ?? undefined,
				expiresIn,
			}),
		),
	);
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
	template?: AuthEmailTemplate | null;
}): AuthEmailMessage {
	const appName = singleLine(input.appName);
	const kind = input.kind ?? "reset";
	return render(
		applyTemplate(
			{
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
			},
			input.template,
			templateValues(input),
		),
	);
}

/**
 * Sample of one auth email with a project's overrides, for the dashboard's
 * template editor. Uses placeholder links and a sample code.
 */
export function previewAuthEmail(
	kind: AuthEmailKind,
	input: {
		appName: string;
		template?: AuthEmailTemplate | null;
		/** Sign-in links are on too, so code emails carry the link. */
		withLink?: boolean;
		to?: string;
	},
): AuthEmailMessage {
	const to = input.to ?? "jane@example.com";
	const base = "https://app.example.com/_ploy/auth";
	const common = { appName: input.appName, to, template: input.template };
	switch (kind) {
		case "verify_email":
			return verifyEmailMessage({
				...common,
				url: `${base}/email/verify?token=sample`,
			});
		case "reset_password":
			return resetPasswordMessage({
				...common,
				url: `${base}/reset-password?token=sample`,
			});
		case "magic_link":
			return magicLinkMessage({
				...common,
				url: `${base}/magic-link/verify?token=sample`,
			});
		case "email_code":
			return emailCodeMessage({
				...common,
				code: "123456",
				url: input.withLink ? `${base}/magic-link/verify?token=sample` : null,
			});
		case "password_changed":
			return passwordChangedMessage({ ...common, kind: "changed" });
	}
}
