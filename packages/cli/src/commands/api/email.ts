/* eslint-disable no-console */
/**
 * Email subcommand for API: email access and sending domains.
 */

import { Command } from "commander";

import { getApiClient } from "@/lib/api-client.js";
import { exitOnApiError, requireData } from "@/lib/api-request.js";

import { describeDmarcSender, dmarcOtherSendersAdvice } from "@meetploy/shared";

import { registerDmarcCommands } from "./email-dmarc.js";

import type { paths } from "@/lib/api/v1.js";

export type EmailOverview =
	paths["/orgs/{orgId}/email"]["get"]["responses"]["200"]["content"]["application/json"];
export type EmailDomain = EmailOverview["domains"][number];
type EmailAccessResponse =
	paths["/orgs/{orgId}/email/access"]["post"]["responses"]["200"]["content"]["application/json"];
type EmailDomainResponse =
	paths["/orgs/{orgId}/email/domains"]["post"]["responses"]["201"]["content"]["application/json"];
type EmailInboundList =
	paths["/orgs/{orgId}/email/inbound"]["get"]["responses"]["200"]["content"]["application/json"];
export type EmailInbound = EmailInboundList["messages"][number];
type EmailInboundRetryResponse =
	paths["/orgs/{orgId}/email/inbound/{id}/retry"]["post"]["responses"]["200"]["content"]["application/json"];
type EmailDeliverability =
	paths["/orgs/{orgId}/email/deliverability"]["get"]["responses"]["200"]["content"]["application/json"];
export type EmailBlockedAddress =
	EmailDeliverability["blocked"]["addresses"][number];
type EmailLiftResponse =
	paths["/orgs/{orgId}/email/blocked/lift"]["post"]["responses"]["200"]["content"]["application/json"];

export interface EmailOrgOptions {
	org: string;
	json?: boolean;
}

export interface EmailRequestAccessOptions extends EmailOrgOptions {
	useCase: string;
}

export interface EmailRemoveDomainOptions extends EmailOrgOptions {
	yes?: boolean;
}

export interface EmailInboundListOptions extends EmailOrgOptions {
	project?: string;
}

export interface EmailBlockedListOptions extends EmailOrgOptions {
	project?: string;
	offset?: string;
}

export interface EmailAddDomainOptions extends EmailOrgOptions {
	receiveOnly?: boolean;
	dmarc?: string;
}

export interface EmailDmarcOptions extends EmailOrgOptions {
	restore?: boolean;
}

type DmarcSetting = NonNullable<
	paths["/orgs/{orgId}/email/domains/{domainId}"]["patch"]["requestBody"]
>["content"]["application/json"]["dmarcPolicy"];

const DMARC_SETTINGS = ["auto", "none", "quarantine", "reject"] as const;

function parseDmarcSetting(value: string): DmarcSetting {
	const setting = DMARC_SETTINGS.find(
		(candidate) => candidate === value.trim().toLowerCase(),
	);
	if (!setting) {
		console.error(
			`Error: DMARC policy must be one of ${DMARC_SETTINGS.join(", ")}.`,
		);
		process.exit(1);
	}
	return setting;
}

const ACCESS_HINTS = {
	403: "Only organization owners and admins can change email settings.",
};
const DOMAIN_HINTS = {
	...ACCESS_HINTS,
	404: "The domain was not found. Run 'ploy api email show --org <id>' to list domains.",
};

export function createEmailCommand(): Command {
	const email = new Command("email").description(
		"Manage Ploy Email access and sending domains via the Ploy API",
	);

	email
		.command("show")
		.aliases(["status", "list", "ls"])
		.description("Show email access and the organization's domains")
		.requiredOption("--org <id>", "Organization ID")
		.option("--json", "Output as JSON (useful for scripts and agents)")
		.addHelpText(
			"after",
			[
				"",
				"Examples:",
				"  ploy api email show --org org123",
				"  ploy api email show --org org123 --json",
			].join("\n"),
		)
		.action(async (options: EmailOrgOptions) => {
			await showEmail(options);
		});

	email
		.command("request-access")
		.description("Request access to Ploy Email for the organization")
		.requiredOption("--org <id>", "Organization ID")
		.requiredOption(
			"--use-case <text>",
			"What the organization sends, e.g. 'Sign-in and receipt emails'",
		)
		.option("--json", "Output as JSON")
		.action(async (options: EmailRequestAccessOptions) => {
			await requestEmailAccess(options);
		});

	const domain = email
		.command("domain")
		.alias("domains")
		.description("Add, verify, and remove custom sending domains");

	domain
		.command("add <domain>")
		.description(
			"Add a custom sending domain. On Ploy DNS its records are added for you",
		)
		.requiredOption("--org <id>", "Organization ID")
		.option(
			"--dmarc <policy>",
			"DMARC policy Ploy writes: auto (default), none, quarantine or reject",
		)
		.option(
			"--receive-only",
			"Never allow sending from the domain. Cannot be changed later",
		)
		.option("--json", "Output as JSON")
		.addHelpText(
			"after",
			[
				"",
				"Examples:",
				"  ploy api email domain add mail.example.com --org org123",
				"  ploy api email domain add in.example.com --receive-only --org org123",
			].join("\n"),
		)
		.action(async (name: string, options: EmailAddDomainOptions) => {
			await addEmailDomain(name, options);
		});

	domain
		.command("verify <domain>")
		.alias("check")
		.description("Check the domain's DNS records and verification now")
		.requiredOption("--org <id>", "Organization ID")
		.option("--json", "Output as JSON")
		.action(async (ref: string, options: EmailOrgOptions) => {
			await verifyEmailDomain(ref, options);
		});

	domain
		.command("receiving <domain> <state>")
		.description("Turn receiving email on a custom domain on or off")
		.requiredOption("--org <id>", "Organization ID")
		.option("--json", "Output as JSON")
		.addHelpText(
			"after",
			[
				"",
				"<state> is 'on' or 'off'. On Ploy DNS the inbound MX record is",
				"added or removed for you.",
				"",
				"Example:",
				"  ploy api email domain receiving mail.example.com on --org org123",
			].join("\n"),
		)
		.action(async (ref: string, state: string, options: EmailOrgOptions) => {
			await setEmailDomainReceiving(ref, state, options);
		});

	domain
		.command("dmarc <domain> [policy]")
		.description("Show or set the DMARC policy Ploy writes for a custom domain")
		.requiredOption("--org <id>", "Organization ID")
		.option(
			"--restore",
			"Remove your own _dmarc record from Ploy DNS and let Ploy write it again",
		)
		.option("--json", "Output as JSON")
		.addHelpText(
			"after",
			[
				"",
				"[policy] is one of:",
				"  auto        reject when the Ploy DNS zone shows no mail senders other",
				"              than Ploy, none otherwise (default)",
				"  none        monitor only",
				"  quarantine  receivers put failing mail in spam",
				"  reject      receivers refuse failing mail",
				"",
				"Without [policy], shows the policy, who owns the record and the other",
				"mail senders found in the zone.",
				"",
				"Examples:",
				"  ploy api email domain dmarc mail.example.com --org org123",
				"  ploy api email domain dmarc mail.example.com reject --org org123",
				"  ploy api email domain dmarc mail.example.com --restore --org org123",
			].join("\n"),
		)
		.action(
			async (
				ref: string,
				policy: string | undefined,
				options: EmailDmarcOptions,
			) => {
				await setEmailDomainDmarc(ref, policy, options);
			},
		);

	domain
		.command("remove <domain>")
		.aliases(["rm", "delete"])
		.description(
			"Remove a custom sending domain (organization owners and admins only)",
		)
		.requiredOption("--org <id>", "Organization ID")
		.option("--yes", "Confirm the removal")
		.option("--json", "Output as JSON")
		.action(async (ref: string, options: EmailRemoveDomainOptions) => {
			await removeEmailDomain(ref, options);
		});

	registerDmarcCommands(domain);

	const inbound = email
		.command("inbound")
		.description("List received email and retry failed deliveries");

	inbound
		.command("list")
		.alias("ls")
		.description("List the organization's latest 100 received emails")
		.requiredOption("--org <id>", "Organization ID")
		.option("--project <id>", "Only emails received by this project")
		.option("--json", "Output as JSON")
		.addHelpText(
			"after",
			[
				"",
				"Examples:",
				"  ploy api email inbound list --org org123",
				"  ploy api email inbound list --org org123 --project prj123 --json",
			].join("\n"),
		)
		.action(async (options: EmailInboundListOptions) => {
			await listInboundEmail(options);
		});

	inbound
		.command("retry <id>")
		.description(
			"Deliver a failed received email to its project's email() handler again (owners and admins, up to 3 times while the stored copy is kept)",
		)
		.requiredOption("--org <id>", "Organization ID")
		.option("--json", "Output as JSON")
		.addHelpText(
			"after",
			[
				"",
				"Example:",
				"  ploy api email inbound retry inb123 --org org123",
			].join("\n"),
		)
		.action(async (id: string, options: EmailOrgOptions) => {
			await retryInboundEmail(id, options);
		});

	const blocked = email
		.command("blocked")
		.description("List blocked addresses and lift a block");

	blocked
		.command("list")
		.alias("ls")
		.description(
			"List addresses that are no longer emailed, why, and when the block can be lifted",
		)
		.requiredOption("--org <id>", "Organization ID")
		.option("--project <id>", "Only addresses this project's email got blocked")
		.option("--offset <n>", "Skip this many addresses (100 are listed at once)")
		.option("--json", "Output as JSON")
		.addHelpText(
			"after",
			[
				"",
				"Examples:",
				"  ploy api email blocked list --org org123",
				"  ploy api email blocked list --org org123 --project prj123 --json",
			].join("\n"),
		)
		.action(async (options: EmailBlockedListOptions) => {
			await listBlockedEmail(options);
		});

	blocked
		.command("lift <address>")
		.description(
			"Allow email to an address again after its mailbox was created or repaired (owners and admins; a new bounce blocks it for longer)",
		)
		.requiredOption("--org <id>", "Organization ID")
		.option("--json", "Output as JSON")
		.addHelpText(
			"after",
			[
				"",
				"Example:",
				"  ploy api email blocked lift user@example.com --org org123",
			].join("\n"),
		)
		.action(async (address: string, options: EmailOrgOptions) => {
			await liftBlockedEmail(address, options);
		});

	email.addHelpText(
		"after",
		["", "<domain> is a domain name (mail.example.com) or a domain ID."].join(
			"\n",
		),
	);

	return email;
}

const INBOUND_HINTS = {
	...ACCESS_HINTS,
	403: "Only organization owners and admins can retry received email.",
	404: "The email was not found. Run 'ploy api email inbound list --org <id>' to list received email.",
};

function printInbound(message: EmailInbound): void {
	console.log(
		`${message.id}  ${message.status}  ${message.createdAt}  ${message.projectName ?? "no project"}`,
	);
	console.log(`  ${message.from} -> ${message.recipient}`);
	console.log(`  Subject: ${message.subject || "(none)"}`);
	const detail = message.rejectReason ?? message.error;
	if (detail) {
		console.log(`  ${message.rejectReason ? "Rejected" : "Error"}: ${detail}`);
	}
	if (message.status === "received" && message.nextAttemptAt) {
		console.log(`  Next attempt: ${message.nextAttemptAt}`);
	}
	if (message.status === "failed") {
		console.log(
			message.retryable
				? `  Retryable: yes (${String(message.manualRetriesRemaining)} left)`
				: "  Retryable: no",
		);
	}
}

export async function listInboundEmail(
	options: EmailInboundListOptions,
): Promise<void> {
	try {
		const client = await getApiClient();
		const { messages } = await requireData<EmailInboundList>(
			client.GET("/orgs/{orgId}/email/inbound", {
				params: {
					path: { orgId: options.org },
					query: options.project ? { projectId: options.project } : {},
				},
			}),
			"Failed to list received email",
		);
		if (options.json) {
			console.log(JSON.stringify(messages, null, 2));
			return;
		}
		if (messages.length === 0) {
			console.log("No email received yet.");
			return;
		}
		for (const message of messages) {
			printInbound(message);
			console.log("");
		}
	} catch (error) {
		exitOnApiError(error, INBOUND_HINTS);
	}
}

export async function retryInboundEmail(
	id: string,
	options: EmailOrgOptions,
): Promise<void> {
	try {
		const client = await getApiClient();
		const { message } = await requireData<EmailInboundRetryResponse>(
			client.POST("/orgs/{orgId}/email/inbound/{id}/retry", {
				params: { path: { orgId: options.org, id } },
			}),
			"Failed to retry the email",
		);
		if (options.json) {
			console.log(JSON.stringify(message, null, 2));
			return;
		}
		console.log(
			`Queued ${message.id} for delivery again (${String(message.manualRetriesRemaining)} manual ${message.manualRetriesRemaining === 1 ? "retry" : "retries"} left).`,
		);
		console.log(
			`Check the result with 'ploy api email inbound list --org ${options.org}'.`,
		);
	} catch (error) {
		exitOnApiError(error, INBOUND_HINTS);
	}
}

const BLOCKED_PAGE_SIZE = 100;

const BLOCK_REASONS: Record<EmailBlockedAddress["reason"], string> = {
	bounce: "bounced",
	complaint: "marked as spam",
	manual: "blocked",
};

function describeLift(lift: EmailBlockedAddress["lift"]): string {
	if (lift.status === "available") {
		return "now";
	}
	return lift.availableAt ? `from ${lift.availableAt}` : "only by Ploy support";
}

export async function listBlockedEmail(
	options: EmailBlockedListOptions,
): Promise<void> {
	const offset = Number(options.offset ?? 0);
	if (!Number.isInteger(offset) || offset < 0) {
		console.error("Error: --offset must be a whole number, 0 or more.");
		process.exit(1);
	}
	try {
		const client = await getApiClient();
		const { blocked } = await requireData<EmailDeliverability>(
			client.GET("/orgs/{orgId}/email/deliverability", {
				params: {
					path: { orgId: options.org },
					query: {
						...(options.project ? { projectId: options.project } : {}),
						blockedLimit: BLOCKED_PAGE_SIZE,
						blockedOffset: offset,
					},
				},
			}),
			"Failed to list blocked addresses",
		);
		if (options.json) {
			console.log(JSON.stringify(blocked, null, 2));
			return;
		}
		if (blocked.total === 0) {
			console.log("No address is blocked.");
			return;
		}
		for (const address of blocked.addresses) {
			console.log(
				`${address.email}  ${BLOCK_REASONS[address.reason]}  ${address.createdAt}`,
			);
			if (address.detail) {
				console.log(`  ${address.detail}`);
			}
			console.log(`  Can be lifted: ${describeLift(address.lift)}`);
		}
		const next = offset + blocked.addresses.length;
		if (next < blocked.total) {
			console.log(
				`${String(blocked.total - next)} more. Continue with --offset ${String(next)}.`,
			);
		}
	} catch (error) {
		exitOnApiError(error);
	}
}

export async function liftBlockedEmail(
	address: string,
	options: EmailOrgOptions,
): Promise<void> {
	try {
		const client = await getApiClient();
		const { lift } = await requireData<EmailLiftResponse>(
			client.POST("/orgs/{orgId}/email/blocked/lift", {
				params: { path: { orgId: options.org } },
				body: { email: address },
			}),
			"Failed to lift the block",
		);
		if (options.json) {
			console.log(JSON.stringify(lift, null, 2));
			return;
		}
		console.log(`Lifted the block of ${lift.email}. Nothing was sent.`);
	} catch (error) {
		exitOnApiError(error);
	}
}

export async function fetchEmailOverview(
	orgId: string,
): Promise<EmailOverview> {
	const client = await getApiClient();
	return await requireData<EmailOverview>(
		client.GET("/orgs/{orgId}/email", {
			params: { path: { orgId } },
		}),
		"Failed to load email settings",
	);
}

/** Finds a domain by ID or by name. */
export async function resolveEmailDomain(
	orgId: string,
	ref: string,
): Promise<EmailDomain> {
	const { domains } = await fetchEmailOverview(orgId);
	const normalized = ref.trim().toLowerCase().replace(/\.$/, "");
	const found = domains.find(
		(domain) => domain.id === ref || domain.domain === normalized,
	);
	if (!found) {
		console.error(
			`Error: No email domain '${ref}' in this organization. Run 'ploy api email show --org ${orgId}' to list domains.`,
		);
		process.exit(1);
	}
	return found;
}

function printDmarc(domain: EmailDomain): void {
	const { dmarc } = domain;
	if (!dmarc) {
		return;
	}
	const setting =
		dmarc.setting === "auto" ? "automatic" : `set to ${dmarc.setting}`;
	if (dmarc.owner === "customer") {
		console.log(
			`  DMARC: managed by your own _dmarc record (${dmarc.record ?? ""}).`,
		);
		console.log(
			`    Ploy leaves it alone. To let Ploy manage it (${setting}), run 'ploy api email domain dmarc ${domain.domain} --restore --org <id>'.`,
		);
	} else if (dmarc.owner === "ploy") {
		console.log(
			`  DMARC: p=${dmarc.policy} (${setting}), written to Ploy DNS: ${dmarc.record ?? ""}`,
		);
	} else {
		console.log(
			`  DMARC: p=${dmarc.policy} suggested (${setting}). Ploy can't see this domain's DNS zone, so it cannot check for other senders.`,
		);
	}
	const senders = dmarc.otherSenders ?? [];
	if (senders.length === 0) {
		return;
	}
	console.log("  Other email senders found in this zone:");
	for (const sender of senders) {
		console.log(
			`    - ${sender.service ?? "Unknown service"}: ${describeDmarcSender(sender)}`,
		);
	}
	const ownPolicy = dmarc.recordPolicy ?? "none";
	console.log(
		`  ${
			dmarc.owner === "customer"
				? dmarcOtherSendersAdvice(ownPolicy, ownPolicy)
				: dmarcOtherSendersAdvice(dmarc.setting, dmarc.policy)
		}`,
	);
}

function printDomain(domain: EmailDomain): void {
	const flags = [
		domain.kind === "platform" ? "ploy.email" : "custom",
		domain.status,
		domain.receiveOnly ? "receive-only" : null,
		domain.receivingEnabled ? "receiving" : null,
		domain.managedDns ? "Ploy DNS" : null,
	].filter(Boolean);
	console.log(`${domain.domain}  (${domain.id})  ${flags.join(", ")}`);
	if (domain.lastError) {
		console.log(`  Last error: ${domain.lastError}`);
	}
	if (domain.kind !== "custom" || domain.records.length === 0) {
		return;
	}
	console.log(
		domain.managedDns
			? "  Records (written to Ploy DNS for you):"
			: "  Records to add at your DNS provider:",
	);
	for (const record of domain.records) {
		const value =
			record.priority === null
				? record.value
				: `${String(record.priority)} ${record.value}`;
		const status = record.check?.status ?? "unchecked";
		const optional = record.optional ? " (optional)" : "";
		console.log(
			`    ${record.type.padEnd(6)}${record.name}  ${value}  [${status}]${optional}`,
		);
		if (record.check?.hint) {
			console.log(`      ${record.check.hint}`);
		}
	}
	printDmarc(domain);
}

export async function showEmail(options: EmailOrgOptions): Promise<void> {
	try {
		const overview = await fetchEmailOverview(options.org);
		if (options.json) {
			console.log(JSON.stringify(overview, null, 2));
			return;
		}

		const { access, domains } = overview;
		console.log("");
		if (access) {
			console.log(
				`Email access: ${access.status} (daily limit ${String(access.projectDailyLimit)} emails per project)`,
			);
			if (access.reviewNote) {
				console.log(`  Note: ${access.reviewNote}`);
			}
		} else {
			console.log(
				"Email access: not requested. Run 'ploy api email request-access'.",
			);
		}
		console.log("");
		if (domains.length === 0) {
			console.log("No email domains.");
			return;
		}
		console.log("Domains");
		console.log("=======");
		for (const domain of domains) {
			console.log("");
			printDomain(domain);
		}
		console.log("");
	} catch (error) {
		exitOnApiError(error, ACCESS_HINTS);
	}
}

export async function requestEmailAccess(
	options: EmailRequestAccessOptions,
): Promise<void> {
	try {
		const client = await getApiClient();
		const { access } = await requireData<EmailAccessResponse>(
			client.POST("/orgs/{orgId}/email/access", {
				params: { path: { orgId: options.org } },
				body: { useCase: options.useCase },
			}),
			"Failed to request email access",
		);
		if (options.json) {
			console.log(JSON.stringify(access, null, 2));
			return;
		}
		console.log(`Email access ${access.status}.`);
	} catch (error) {
		exitOnApiError(error, ACCESS_HINTS);
	}
}

function printDomainResult(domain: EmailDomain, json?: boolean): void {
	if (json) {
		console.log(JSON.stringify(domain, null, 2));
		return;
	}
	printDomain(domain);
}

export async function addEmailDomain(
	name: string,
	options: EmailAddDomainOptions,
): Promise<void> {
	const dmarcPolicy =
		options.dmarc === undefined ? undefined : parseDmarcSetting(options.dmarc);
	try {
		const client = await getApiClient();
		const { domain } = await requireData<EmailDomainResponse>(
			client.POST(
				options.receiveOnly
					? "/orgs/{orgId}/email/receive-only-domains"
					: "/orgs/{orgId}/email/domains",
				{
					params: { path: { orgId: options.org } },
					body: dmarcPolicy ? { domain: name, dmarcPolicy } : { domain: name },
				},
			),
			"Failed to add the email domain",
		);
		printDomainResult(domain, options.json);
	} catch (error) {
		exitOnApiError(error, ACCESS_HINTS);
	}
}

export async function verifyEmailDomain(
	ref: string,
	options: EmailOrgOptions,
): Promise<void> {
	try {
		const target = await resolveEmailDomain(options.org, ref);
		const client = await getApiClient();
		const { domain } = await requireData<EmailDomainResponse>(
			client.POST("/orgs/{orgId}/email/domains/{domainId}/verify", {
				params: { path: { orgId: options.org, domainId: target.id } },
			}),
			"Failed to verify the email domain",
		);
		printDomainResult(domain, options.json);
	} catch (error) {
		exitOnApiError(error, DOMAIN_HINTS);
	}
}

export async function setEmailDomainReceiving(
	ref: string,
	state: string,
	options: EmailOrgOptions,
): Promise<void> {
	if (state !== "on" && state !== "off") {
		console.error("Error: <state> must be 'on' or 'off'.");
		process.exit(1);
	}
	try {
		const target = await resolveEmailDomain(options.org, ref);
		const client = await getApiClient();
		const { domain } = await requireData<EmailDomainResponse>(
			client.PATCH("/orgs/{orgId}/email/domains/{domainId}", {
				params: { path: { orgId: options.org, domainId: target.id } },
				body: { receivingEnabled: state === "on" },
			}),
			"Failed to update the email domain",
		);
		printDomainResult(domain, options.json);
	} catch (error) {
		exitOnApiError(error, DOMAIN_HINTS);
	}
}

export async function setEmailDomainDmarc(
	ref: string,
	policy: string | undefined,
	options: EmailDmarcOptions,
): Promise<void> {
	if (policy !== undefined && options.restore) {
		console.error("Error: Pass either [policy] or --restore, not both.");
		process.exit(1);
	}
	const dmarcPolicy =
		policy === undefined ? undefined : parseDmarcSetting(policy);
	try {
		const target = await resolveEmailDomain(options.org, ref);
		if (!dmarcPolicy && !options.restore) {
			if (options.json) {
				console.log(JSON.stringify(target.dmarc, null, 2));
				return;
			}
			printDmarc(target);
			return;
		}
		const client = await getApiClient();
		const params = { path: { orgId: options.org, domainId: target.id } };
		const { domain } = await requireData<EmailDomainResponse>(
			dmarcPolicy
				? client.PATCH("/orgs/{orgId}/email/domains/{domainId}", {
						params,
						body: { dmarcPolicy },
					})
				: client.POST("/orgs/{orgId}/email/domains/{domainId}/dmarc/restore", {
						params,
					}),
			"Failed to update the domain's DMARC policy",
		);
		if (options.json) {
			console.log(JSON.stringify(domain.dmarc, null, 2));
			return;
		}
		printDmarc(domain);
	} catch (error) {
		exitOnApiError(error, DOMAIN_HINTS);
	}
}

export async function removeEmailDomain(
	ref: string,
	options: EmailRemoveDomainOptions,
): Promise<void> {
	try {
		const target = await resolveEmailDomain(options.org, ref);
		if (!options.yes) {
			console.error(
				`Error: Removing '${target.domain}' stops every project from sending from it. Re-run with --yes to confirm.`,
			);
			process.exit(1);
		}
		const client = await getApiClient();
		await requireData(
			client.DELETE("/orgs/{orgId}/email/domains/{domainId}", {
				params: { path: { orgId: options.org, domainId: target.id } },
			}),
			"Failed to remove the email domain",
		);
		if (options.json) {
			console.log(
				JSON.stringify(
					{ id: target.id, domain: target.domain, removed: true },
					null,
					2,
				),
			);
			return;
		}
		console.log(`Removed email domain ${target.domain}.`);
	} catch (error) {
		exitOnApiError(error, DOMAIN_HINTS);
	}
}
