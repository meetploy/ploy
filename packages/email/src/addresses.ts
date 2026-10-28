const LOCAL_PART =
	/^[a-z0-9!#$%&'*+/=?^_`{|}~-]+(\.[a-z0-9!#$%&'*+/=?^_`{|}~-]+)*$/i;
const DOMAIN =
	/^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const LABEL = /^[a-z0-9](?:[a-z0-9-]{1,38}[a-z0-9])$/;

export interface Mailbox {
	name: string | null;
	localPart: string;
	domain: string;
	address: string;
}

export function normalizeDomain(value: string): string | null {
	const domain = value.trim().toLowerCase().replace(/\.$/, "");
	return DOMAIN.test(domain) ? domain : null;
}

/** Parses `local@domain` or `Display Name <local@domain>`. */
export function parseMailbox(value: string): Mailbox | null {
	const trimmed = value.trim();
	const angled = /^(.*)<([^<>]+)>$/.exec(trimmed);
	const rawName = angled ? angled[1].trim().replace(/^"(.*)"$/, "$1") : "";
	const address = (angled ? angled[2] : trimmed).trim();

	const at = address.lastIndexOf("@");
	if (at <= 0 || /[\r\n]/.test(trimmed)) {
		return null;
	}
	const localPart = address.slice(0, at);
	const domain = normalizeDomain(address.slice(at + 1));
	if (!domain || localPart.length > 64 || !LOCAL_PART.test(localPart)) {
		return null;
	}

	return {
		name: rawName || null,
		localPart,
		domain,
		address: `${localPart}@${domain}`,
	};
}

/**
 * Formats a From/Reply-To header. Non-ASCII display names use MIME
 * encoded-words, which SES requires.
 */
export function formatMailbox(mailbox: Mailbox): string {
	if (!mailbox.name) {
		return mailbox.address;
	}
	const name = mailbox.name.replace(/[\r\n]/g, " ").trim();
	if (/^[\x20-\x7e]*$/.test(name)) {
		return `"${name.replace(/(["\\])/g, "\\$1")}" <${mailbox.address}>`;
	}
	const encoded = Buffer.from(name, "utf8").toString("base64");
	return `=?UTF-8?B?${encoded}?= <${mailbox.address}>`;
}

/**
 * Labels that must stay with Ploy, plus brand names an organization could use
 * to make <label>.ploy.email look official.
 */
const RESERVED_LABELS = new Set([
	"abuse",
	"admin",
	"administrator",
	"api",
	"app",
	"billing",
	"bounce",
	"dmarc",
	"help",
	"hostmaster",
	"imap",
	"in",
	"inbound",
	"mail",
	"mx",
	"noreply",
	"no-reply",
	"pop",
	"postmaster",
	"root",
	"security",
	"smtp",
	"status",
	"support",
	"webmaster",
	"www",
]);

const PROTECTED_WORDS = [
	"amazon",
	"apple",
	"aws",
	"bank",
	"facebook",
	"github",
	"google",
	"instagram",
	"login",
	"meetploy",
	"microsoft",
	"netflix",
	"paypal",
	"ploy",
	"signin",
	"stripe",
	"verify",
];

/** Returns why a <label>.ploy.email subdomain is not allowed, or null. */
export function subdomainLabelError(label: string): string | null {
	if (!LABEL.test(label)) {
		return "Use 3–40 lowercase letters, digits or hyphens, not starting or ending with a hyphen.";
	}
	if (RESERVED_LABELS.has(label)) {
		return "This name is reserved.";
	}
	if (PROTECTED_WORDS.some((word) => label.includes(word))) {
		return "This name contains a protected brand or keyword.";
	}
	return null;
}

/** A default label derived from the organization name, or an opaque one. */
export function suggestSubdomainLabel(
	organizationName: string,
	organizationId: string,
): string {
	const slug = organizationName
		.toLowerCase()
		.normalize("NFKD")
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 40)
		.replace(/-+$/, "");
	return slug && !subdomainLabelError(slug)
		? slug
		: `o-${organizationId.toLowerCase().replace(/[^a-z0-9]/g, "")}`.slice(
				0,
				40,
			);
}
