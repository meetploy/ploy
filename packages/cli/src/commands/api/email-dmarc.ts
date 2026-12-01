/* eslint-disable no-console */
/**
 * `ploy api email domain dmarc`: DMARC aggregate reports of a custom domain.
 */

import { getApiClient } from "@/lib/api-client.js";
import { exitOnApiError, requireData } from "@/lib/api-request.js";

import { resolveEmailDomain } from "./email.js";

import type { EmailOrgOptions } from "./email.js";
import type { paths } from "@/lib/api/v1.js";
import type { Command } from "commander";

type DmarcReportsResponse =
	paths["/orgs/{orgId}/email/domains/{domainId}/dmarc/reports"]["get"]["responses"]["200"]["content"]["application/json"];
export type DmarcReports = DmarcReportsResponse["reports"];

export interface EmailDmarcOptions extends EmailOrgOptions {
	days?: string;
}

const HINTS = {
	400: "DMARC reports are collected for custom domains only.",
	403: "Only organization owners and admins can change email settings.",
	404: "The domain was not found. Run 'ploy api email show --org <id>' to list domains.",
};

const VERDICTS: Record<
	DmarcReports["summary"]["readiness"]["verdict"],
	string
> = {
	enforced: "p=reject is in effect",
	ready: "ready for p=reject",
	not_ready: "not ready for p=reject",
	insufficient_data: "collecting data",
};

function percent(value: number | null): string {
	return value === null
		? "-"
		: `${(Math.round(value * 1000) / 10).toString()}%`;
}

export function registerDmarcCommands(domain: Command): void {
	domain
		.command("dmarc <domain>")
		.description(
			"Show the domain's DMARC reports: pass rate, sending sources and whether p=reject is safe",
		)
		.requiredOption("--org <id>", "Organization ID")
		.option("--days <n>", "Days of reports to summarize (1-90)", "30")
		.option("--json", "Output as JSON")
		.addHelpText(
			"after",
			[
				"",
				"Examples:",
				"  ploy api email domain dmarc mail.example.com --org org123",
				"  ploy api email domain dmarc mail.example.com --org org123 --days 7 --json",
			].join("\n"),
		)
		.action(async (ref: string, options: EmailDmarcOptions) => {
			await showDmarcReports(ref, options);
		});

	domain
		.command("dmarc-reports <domain> <state>")
		.description("Turn collecting DMARC reports for a custom domain on or off")
		.requiredOption("--org <id>", "Organization ID")
		.option("--json", "Output as JSON")
		.addHelpText(
			"after",
			[
				"",
				"<state> is 'on' or 'off'.",
				"",
				"Example:",
				"  ploy api email domain dmarc-reports mail.example.com off --org org123",
			].join("\n"),
		)
		.action(async (ref: string, state: string, options: EmailOrgOptions) => {
			await setDmarcReports(ref, state, options);
		});
}

function printReports(domain: string, reports: DmarcReports): void {
	const { summary } = reports;
	console.log(`DMARC reports for ${domain}`);
	if (!reports.enabled) {
		console.log(
			"  Collection is off. Turn it on with 'dmarc-reports <domain> on'.",
		);
		return;
	}
	console.log(`  Report address: ${reports.address}`);
	if (reports.published.ruaPresent) {
		console.log("  The DMARC record sends reports to Ploy.");
	} else {
		console.log(
			`  Not in the DMARC record yet. Add this tag to _dmarc.${domain}: ${reports.ruaTag}`,
		);
		if (reports.published.record) {
			console.log(`  Current record: ${reports.published.record}`);
		}
	}
	console.log("");
	console.log(
		`  Last ${summary.windowDays.toString()} days: ${summary.messages.toString()} messages, ${percent(summary.passRate)} pass DMARC, ${summary.reports.toString()} reports from ${summary.reporters.length.toString()} reporters`,
	);
	console.log(
		`  Verdict: ${VERDICTS[summary.readiness.verdict]} (${summary.readiness.daysCovered.toString()}/${summary.readiness.minDays.toString()} days, ${summary.readiness.messages.toString()}/${summary.readiness.minMessages.toString()} messages)`,
	);
	for (const issue of summary.readiness.issues) {
		console.log(`    - ${issue}`);
	}
	if (summary.sources.length === 0) {
		return;
	}
	console.log("");
	console.log("  Sources");
	for (const source of summary.sources) {
		console.log(
			`    ${source.status.toUpperCase().padEnd(6)}${source.name}  ${source.messages.toString()} messages, ${percent(source.passRate)} pass  (${source.ips.slice(0, 3).join(", ")}${source.ipCount > 3 ? ", …" : ""})`,
		);
		if (source.status !== "pass") {
			for (const hint of source.hints) {
				console.log(`          ${hint}`);
			}
		}
	}
	if (reports.lastFailure) {
		console.log("");
		console.log(`  Last unreadable report: ${reports.lastFailure.error}`);
	}
}

export async function showDmarcReports(
	ref: string,
	options: EmailDmarcOptions,
): Promise<void> {
	const days = Number(options.days ?? "30");
	if (!Number.isInteger(days) || days < 1 || days > 90) {
		console.error("Error: --days must be a whole number from 1 to 90.");
		process.exit(1);
	}
	try {
		const target = await resolveEmailDomain(options.org, ref);
		const client = await getApiClient();
		const { reports } = await requireData<DmarcReportsResponse>(
			client.GET("/orgs/{orgId}/email/domains/{domainId}/dmarc/reports", {
				params: {
					path: { orgId: options.org, domainId: target.id },
					query: { days },
				},
			}),
			"Failed to load DMARC reports",
		);
		if (options.json) {
			console.log(JSON.stringify(reports, null, 2));
			return;
		}
		printReports(target.domain, reports);
	} catch (error) {
		exitOnApiError(error, HINTS);
	}
}

export async function setDmarcReports(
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
		const { reports } = await requireData<DmarcReportsResponse>(
			client.PATCH("/orgs/{orgId}/email/domains/{domainId}/dmarc/reports", {
				params: { path: { orgId: options.org, domainId: target.id } },
				body: { enabled: state === "on" },
			}),
			"Failed to update DMARC reports",
		);
		if (options.json) {
			console.log(JSON.stringify(reports, null, 2));
			return;
		}
		console.log(
			reports.enabled
				? `Collecting DMARC reports for ${target.domain} at ${reports.address}.`
				: `Stopped collecting DMARC reports for ${target.domain}.`,
		);
	} catch (error) {
		exitOnApiError(error, HINTS);
	}
}
