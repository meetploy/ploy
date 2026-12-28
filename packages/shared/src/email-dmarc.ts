export type EmailDmarcSetting = "auto" | "none" | "quarantine" | "reject";
export type EmailDmarcRecordPolicy = "none" | "quarantine" | "reject";

export interface EmailDmarcSenderSummary {
	kind: "spf" | "dkim" | "mx" | "subdomain_spf" | "subdomain_cname";
	name: string;
	detail: string;
	service: string | null;
}

const SENDER_KINDS: Record<EmailDmarcSenderSummary["kind"], string> = {
	spf: "SPF",
	dkim: "DKIM",
	mx: "MX",
	subdomain_spf: "subdomain SPF",
	subdomain_cname: "return-path CNAME",
};

/**
 * e.g. "include:_spf.google.com (SPF at example.com)" or
 * "google._domainkey.example.com (DKIM)".
 */
export function describeDmarcSender(sender: EmailDmarcSenderSummary): string {
	return sender.kind === "dkim"
		? `${sender.name} (DKIM)`
		: `${sender.detail} (${SENDER_KINDS[sender.kind]} at ${sender.name})`;
}

export const DMARC_SETTING_LABELS: Record<EmailDmarcSetting, string> = {
	auto: "Automatic",
	none: "None (monitor only)",
	quarantine: "Quarantine",
	reject: "Reject",
};

/**
 * What the other senders found in the zone mean for the domain's DMARC
 * policy, and what the customer has to set up before tightening it.
 */
export function dmarcOtherSendersAdvice(
	setting: EmailDmarcSetting,
	policy: EmailDmarcRecordPolicy,
): string {
	if (setting === "auto") {
		return "Ploy set DMARC to p=none so their mail isn't rejected. To enforce p=reject, make sure each of these services is set up for SPF or DKIM alignment with your domain, then set the DMARC policy to reject or edit the _dmarc record.";
	}
	if (policy === "none") {
		return "DMARC is set to p=none, so their mail is delivered. Before tightening it, make sure each of these services is set up for SPF or DKIM alignment with your domain.";
	}
	return `DMARC is set to p=${policy} anyway: receivers ${policy === "reject" ? "reject" : "quarantine"} mail from these services unless each is set up for SPF or DKIM alignment with your domain.`;
}
