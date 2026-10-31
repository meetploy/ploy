/** Ploy Auth emails whose wording a project can override. */
export const AUTH_EMAIL_KINDS = [
	"verify_email",
	"magic_link",
	"email_code",
	"reset_password",
	"password_changed",
] as const;

export type AuthEmailKind = (typeof AUTH_EMAIL_KINDS)[number];

export function isAuthEmailKind(value: string): value is AuthEmailKind {
	return (AUTH_EMAIL_KINDS as readonly string[]).includes(value);
}

/**
 * Plain-text overrides for one auth email. Empty or missing fields keep the
 * default wording. Placeholders: {{app_name}}, {{email}}, {{link}}, {{code}},
 * {{expires_in}}.
 */
export interface AuthEmailTemplate {
	subject?: string | null;
	heading?: string | null;
	/** Paragraphs are separated by blank lines. */
	body?: string | null;
	buttonLabel?: string | null;
}

export type AuthEmailTemplates = Partial<
	Record<AuthEmailKind, AuthEmailTemplate>
>;

/** Maximum lengths of the template fields, enforced where they are saved. */
export const AUTH_EMAIL_TEMPLATE_LIMITS = {
	subject: 200,
	heading: 200,
	body: 2000,
	buttonLabel: 50,
} as const satisfies Record<keyof AuthEmailTemplate, number>;

const TEMPLATE_FIELDS = Object.keys(
	AUTH_EMAIL_TEMPLATE_LIMITS,
) as (keyof AuthEmailTemplate)[];

/**
 * Keeps known kinds and fields with non-empty text, trimmed and capped at the
 * limits. Returns null when nothing is overridden.
 */
export function normalizeAuthEmailTemplates(
	value: unknown,
): AuthEmailTemplates | null {
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		return null;
	}
	const input = value as Record<string, unknown>;
	const templates: AuthEmailTemplates = {};
	for (const kind of AUTH_EMAIL_KINDS) {
		const raw = input[kind];
		if (!raw || typeof raw !== "object") {
			continue;
		}
		const template: AuthEmailTemplate = {};
		for (const field of TEMPLATE_FIELDS) {
			const text = (raw as Record<string, unknown>)[field];
			if (typeof text === "string" && text.trim()) {
				template[field] = text
					.trim()
					.slice(0, AUTH_EMAIL_TEMPLATE_LIMITS[field]);
			}
		}
		if (Object.keys(template).length > 0) {
			templates[kind] = template;
		}
	}
	return Object.keys(templates).length > 0 ? templates : null;
}

export const AUTH_EMAIL_PLACEHOLDERS = [
	"app_name",
	"email",
	"link",
	"code",
	"expires_in",
] as const;
