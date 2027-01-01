import type { paths } from "@/lib/api/v1";

type EmailDomain =
	paths["/orgs/{orgId}/email"]["get"]["responses"][200]["content"]["application/json"]["domains"][number];

/** The custom domains auth emails can be sent from. */
export function senderDomains<
	T extends Pick<EmailDomain, "kind" | "status" | "receiveOnly">,
>(domains: T[]): T[] {
	return domains.filter(
		(domain) =>
			domain.kind === "custom" &&
			domain.status === "verified" &&
			!domain.receiveOnly,
	);
}
