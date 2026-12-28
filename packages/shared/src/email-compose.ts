import { parseMailbox, isSenderAllowed } from "./email.js";

export interface EmailComposeConfig {
	receive: string;
	from: string;
	senders: string[];
	/** Fixed MIME interpretation for providers that do not sign MIME headers. */
	format?: "plain-utf8-quoted-printable";
}

/** Separate opt-in; never infer authorization from a forwarding target. */
export function validateEmailCompose(
	value: unknown,
	policy: { receive?: string[]; allowed_from?: string[] },
): asserts value is EmailComposeConfig {
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		throw new Error("email.compose must be an object");
	}
	const config = value as Record<string, unknown>;
	const receive =
		typeof config.receive === "string" ? parseMailbox(config.receive) : null;
	const from =
		typeof config.from === "string" ? parseMailbox(config.from) : null;
	if (
		!receive ||
		receive.name ||
		receive.address.includes("+") ||
		!from ||
		from.address.includes("+") ||
		receive.address === from.address
	) {
		throw new Error(
			"email.compose requires distinct exact receive and from addresses without +tags",
		);
	}
	if (
		!Array.isArray(config.senders) ||
		config.senders.length < 1 ||
		config.senders.length > 10 ||
		config.senders.some(
			(sender) =>
				typeof sender !== "string" ||
				!parseMailbox(sender) ||
				parseMailbox(sender)?.name ||
				sender.includes("*") ||
				sender !== parseMailbox(sender)?.address,
		)
	) {
		throw new Error(
			"email.compose.senders requires 1–10 exact bare mailboxes, never wildcard domains",
		);
	}
	if (
		!policy.receive?.some((address) => address.toLowerCase() === from.address)
	) {
		throw new Error(
			"email.compose.from must be an exact email.receive address so replies can be received",
		);
	}
	if (
		!isSenderAllowed(
			{
				defaultFrom: null,
				allowedFrom: policy.allowed_from ?? [],
				receive: policy.receive ?? [],
			},
			from.address,
		)
	) {
		throw new Error("email.compose.from is not allowed by email.allowed_from");
	}
	if (
		config.senders.some(
			(sender) => sender === receive.address || sender === from.address,
		)
	) {
		throw new Error(
			"email.compose.senders cannot contain the receiving or sending address",
		);
	}
	if (
		config.format !== undefined &&
		config.format !== "plain-utf8-quoted-printable"
	) {
		throw new Error(
			"email.compose.format must be plain-utf8-quoted-printable when set",
		);
	}
}
