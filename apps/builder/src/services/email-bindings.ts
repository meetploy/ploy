import { addLogEntry } from "@/utils/add-log-entry.js";

import {
	BuildLogLevel,
	db,
	EmailDomainKind,
	EmailDomainStatus,
	eq,
	tables,
} from "@meetploy/db";
import {
	emailDomainVerification,
	findReceiveOnlyDomain,
	generateInboxAddress,
} from "@meetploy/email";
import {
	emailPatternDomain,
	emailPatternMatches,
	normalizeEmailPattern,
	parseMailbox,
	validateEmailCompose,
} from "@meetploy/shared";

import type { PloyEmailConfig } from "@meetploy/tools";

/** A receive pattern that cannot be routed; fails the deployment. */
export class EmailRouteError extends Error {
	public constructor(message: string) {
		super(message);
		this.name = "EmailRouteError";
	}
}

/**
 * Checks `email.receive` against the organization: each domain must receive
 * (the ploy.email domain, or a verified custom domain with receiving on) and
 * no pattern may belong to another project. Returns the normalized patterns.
 */
export async function resolveEmailRoutes(
	project: { id: string; organizationId: string },
	receive: readonly string[],
): Promise<string[]> {
	const patterns = [
		...new Set(
			receive.map((pattern) => {
				const normalized = normalizeEmailPattern(pattern);
				if (!normalized) {
					throw new EmailRouteError(
						`email.receive: '${pattern}' is not an address or '*@domain' pattern.`,
					);
				}
				return normalized;
			}),
		),
	];
	if (patterns.length === 0) {
		return [];
	}

	const domains = await db.query.emailDomain.findMany({
		where: {
			organizationId: { eq: project.organizationId },
			domain: { in: [...new Set(patterns.map(emailPatternDomain))] },
		},
		columns: {
			domain: true,
			kind: true,
			status: true,
			receiveOnlyStatus: true,
			receivingEnabled: true,
		},
	});
	for (const pattern of patterns) {
		const domain = emailPatternDomain(pattern);
		const row = domains.find((candidate) => candidate.domain === domain);
		if (!row) {
			throw new EmailRouteError(
				`email.receive: ${domain} is not an email domain of this organization. Use its ploy.email domain or add the domain under Email in the dashboard.`,
			);
		}
		if (
			row.kind === EmailDomainKind.CUSTOM &&
			(emailDomainVerification(row) !== EmailDomainStatus.VERIFIED ||
				!row.receivingEnabled)
		) {
			throw new EmailRouteError(
				`email.receive: ${domain} does not receive email yet. Verify it and turn on receiving under Email in the dashboard.`,
			);
		}
	}

	const taken = await db.query.emailRoute.findMany({
		where: {
			organizationId: { eq: project.organizationId },
			pattern: { in: patterns },
			projectId: { ne: project.id },
		},
		columns: { pattern: true },
		with: { project: { columns: { name: true } } },
	});
	if (taken.length > 0) {
		const [conflict] = taken;
		throw new EmailRouteError(
			`email.receive: ${conflict.pattern} already receives email for project '${conflict.project?.name ?? "unknown"}'. Remove it there first.`,
		);
	}
	return patterns;
}

/** Refuses settings that would send from, or compose at, a receive-only domain. */
async function assertSendingDomains(
	organizationId: string,
	email: PloyEmailConfig | undefined,
): Promise<void> {
	const senders = [email?.from, email?.compose?.from, email?.compose?.receive]
		.flatMap((address) => parseMailbox(address ?? "")?.domain ?? [])
		.concat((email?.allowed_from ?? []).map(emailPatternDomain));
	if (senders.length === 0) {
		return;
	}
	const receiveOnly = await findReceiveOnlyDomain(organizationId, senders);
	if (receiveOnly) {
		throw new EmailRouteError(
			`email: ${receiveOnly} only receives email. Use it in email.receive, not in from, allowed_from or compose.`,
		);
	}
}

/** Replaces the project's routes with `patterns`. */
async function replaceEmailRoutes(
	project: { id: string; organizationId: string },
	patterns: string[],
): Promise<void> {
	await db.transaction(async (tx) => {
		await tx
			.delete(tables.emailRoute)
			.where(eq(tables.emailRoute.projectId, project.id));
		if (patterns.length > 0) {
			await tx.insert(tables.emailRoute).values(
				patterns.map((pattern) => ({
					organizationId: project.organizationId,
					projectId: project.id,
					pattern,
				})),
			);
		}
	});
}

/**
 * Stores the project's `email` settings so the send path can enforce them,
 * and the addresses it receives at. A deploy without an `email` section
 * removes both. Refused receive patterns fail the deployment.
 */
export async function syncEmailBinding(
	deploymentId: string,
	project: { id: string; organizationId: string },
	email: PloyEmailConfig | undefined,
): Promise<void> {
	if (email?.compose !== undefined) {
		validateEmailCompose(email.compose, email);
	}
	let patterns: string[];
	try {
		await assertSendingDomains(project.organizationId, email);
		patterns = await resolveEmailRoutes(project, [
			...(email?.receive ?? []),
			...(email?.compose ? [email.compose.receive] : []),
		]);
	} catch (error) {
		if (error instanceof EmailRouteError) {
			addLogEntry(deploymentId, BuildLogLevel.ERROR, error.message);
		}
		throw error;
	}

	if (!email) {
		await db
			.delete(tables.projectEmailBinding)
			.where(eq(tables.projectEmailBinding.projectId, project.id));
		await replaceEmailRoutes(project, []);
		return;
	}

	if (email.binding) {
		addLogEntry(
			deploymentId,
			BuildLogLevel.INFO,
			`Creating email binding: ${email.binding}${email.from ? ` (from ${email.from})` : ""}`,
		);
	}

	const from = email.from ? parseMailbox(email.from) : null;
	if (
		from &&
		!patterns.some((pattern) => emailPatternMatches(pattern, from.address))
	) {
		addLogEntry(
			deploymentId,
			BuildLogLevel.WARNING,
			`email.from ${from.address} does not receive email, so replies to it are dropped. Add it to email.receive, or pass a replyTo that does.`,
		);
	}

	const existing = await db.query.projectEmailBinding.findFirst({
		where: { projectId: { eq: project.id } },
		columns: { inboxAddress: true },
	});
	const inboxAddress = email.inbox
		? (existing?.inboxAddress ?? generateInboxAddress())
		: null;
	const addresses = inboxAddress ? [...patterns, inboxAddress] : patterns;
	if (addresses.length > 0) {
		addLogEntry(
			deploymentId,
			BuildLogLevel.INFO,
			`Receiving email at: ${addresses.join(", ")}`,
		);
	}
	const values = {
		bindingName: email.binding ?? null,
		fromAddress: email.from ?? null,
		allowedFrom: email.allowed_from ?? [],
		compose: email.compose ?? null,
		inboxAddress,
	};
	await db
		.insert(tables.projectEmailBinding)
		.values({ projectId: project.id, ...values })
		.onConflictDoUpdate({
			target: tables.projectEmailBinding.projectId,
			set: values,
		});
	await replaceEmailRoutes(project, patterns);
}
