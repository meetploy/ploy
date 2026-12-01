import { Resolver } from "node:dns/promises";

import type { EmailDnsRecord } from "@/records.js";
import type { EmailRecordCheck } from "@meetploy/db";

export type RecordCheckStatus = EmailRecordCheck["status"];

/**
 * `found` is what public DNS returned when it differs from the expected value;
 * `hint` is a likely cause the customer can fix, e.g. a doubled domain name.
 */
export type RecordCheck = Pick<EmailRecordCheck, "status" | "found" | "hint">;

function normalize(value: string): string {
	return value.trim().replace(/\.$/, "").toLowerCase();
}

async function lookup(
	resolver: Resolver,
	type: EmailDnsRecord["type"],
	name: string,
): Promise<string[]> {
	try {
		if (type === "CNAME") {
			return await resolver.resolveCname(name);
		}
		if (type === "MX") {
			const mx = await resolver.resolveMx(name);
			return mx.map((entry) => `${entry.priority} ${entry.exchange}`);
		}
		const txt = await resolver.resolveTxt(name);
		return txt.map((chunks) => chunks.join(""));
	} catch {
		return [];
	}
}

function matches(record: EmailDnsRecord, found: string): boolean {
	if (record.type === "MX") {
		const [, exchange = ""] = found.split(" ");
		return normalize(exchange) === normalize(record.value);
	}
	if (record.type === "TXT" && record.purpose === "dmarc") {
		return found.toLowerCase().startsWith("v=dmarc1");
	}
	return normalize(found) === normalize(record.value);
}

/**
 * Checks each record against public DNS, so the customer sees exactly which
 * one is missing or wrong instead of a single "not verified" state.
 */
export async function checkEmailDnsRecords(
	domain: string,
	records: EmailDnsRecord[],
): Promise<RecordCheck[]> {
	const resolver = new Resolver({ timeout: 3000, tries: 2 });
	resolver.setServers(["8.8.8.8", "1.1.1.1"]);

	return await Promise.all(
		records.map(async (record): Promise<RecordCheck> => {
			const found = await lookup(resolver, record.type, record.name);
			if (
				record.purpose === "dmarc" &&
				found.filter((value) => matches(record, value)).length > 1
			) {
				return {
					status: "mismatch",
					found,
					hint: "This name has more than one DMARC record, so receivers ignore DMARC. Keep only one.",
				};
			}
			if (found.some((value) => matches(record, value))) {
				return { status: "ok", found: [], hint: null };
			}
			if (found.length > 0) {
				return {
					status: "mismatch",
					found,
					hint:
						record.type === "CNAME"
							? "If your DNS provider proxies records, set this one to DNS only."
							: null,
				};
			}
			const doubled = await lookup(
				resolver,
				record.type,
				`${record.name}.${domain}`,
			);
			return {
				status: "missing",
				found: [],
				hint:
					doubled.length > 0
						? `Found at ${record.name}.${domain}: your DNS provider appends the domain, so enter only the part before .${domain}.`
						: null,
			};
		}),
	);
}
