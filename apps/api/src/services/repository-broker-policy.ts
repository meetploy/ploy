import { createHash, timingSafeEqual } from "node:crypto";

import { z } from "zod";

export const providerRepositoryId = z
	.string()
	.regex(/^github_[1-9][0-9]*$/)
	.refine(
		(value) => Number.isSafeInteger(Number(value.slice(7))),
		"Invalid GitHub repository ID",
	);

export const brokerId = z
	.string()
	.min(1)
	.max(128)
	.regex(/^[A-Za-z0-9_-]+$/);
export const repositoryIdentity = z
	.object({ issuer: z.string().url(), subject: brokerId })
	.strict();
// Browser consent tickets default to 5 minutes, which existing callers
// (Phantom, Suneiro desktop) validate as an upper bound. A caller that knows the
// user may first have to install or extend the Ploy GitHub App on GitHub (and
// wait for Ploy to import the repository from the installation webhook) can opt
// into up to 30 minutes. The ticket stays one-use, hashed at rest and bound to
// the requesting Ploy user, so a longer window does not widen who can approve.
export const DEFAULT_CONSENT_TICKET_SECONDS = 300;
export const consentTicketSeconds = z.number().int().min(60).max(1800);
export const repositoryPermissions = z
	.array(z.enum(["read", "publish"]))
	.min(1)
	.max(2);
export const gitSha = z.string().regex(/^[a-f0-9]{40}$/);
export const gitBranch = z
	.string()
	.min(1)
	.max(200)
	.refine(
		(v) =>
			!v.startsWith("-") &&
			!v.startsWith("/") &&
			!v.endsWith("/") &&
			!v.endsWith(".") &&
			!v.includes("..") &&
			!v.includes("@{") &&
			!Array.from(v).some(
				(c) =>
					c.charCodeAt(0) <= 32 ||
					c.charCodeAt(0) === 127 ||
					"~^:?*[\\".includes(c),
			) &&
			v
				.split("/")
				.every(
					(part) =>
						part.length > 0 && !part.startsWith(".") && !part.endsWith(".lock"),
				) &&
			v !== "@",
		"Invalid branch",
	);
export const publishCommand = z
	.object({
		operation: z.enum(["push", "pr"]),
		commandId: z.string().uuid(),
		expectedRevision: gitSha,
		expectedContentHash: z.string().regex(/^[a-f0-9]{64}$/),
		confirm: z.literal(true),
		branch: gitBranch,
		base: gitBranch.optional(),
		title: z.string().trim().min(1).max(256).optional(),
		body: z.string().max(65536).optional(),
		draft: z.boolean().optional(),
	})
	.strict()
	.superRefine((v, c) => {
		if (v.operation === "pr" && (!v.base || !v.title || v.base === v.branch)) {
			c.addIssue({
				code: "custom",
				message: "PR requires distinct base and branch and a title",
			});
		}
		if (v.operation !== "pr" && v.draft !== undefined) {
			c.addIssue({ code: "custom", message: "Only a PR can be a draft" });
		}
	});
export const bindingInput = z
	.object({
		tenantId: brokerId,
		repositoryId: providerRepositoryId,
		authorizationId: brokerId,
		version: z.number().int().positive(),
		identity: repositoryIdentity,
	})
	.strict();
export const leaseInput = bindingInput
	.extend({
		taskId: z.string().uuid(),
		revision: gitSha,
		operation: z.enum(["read", "push", "pr"]),
		ttlSeconds: z.number().int().min(5).max(120),
		command: publishCommand.optional(),
	})
	.superRefine((v, c) => {
		if (
			(v.operation === "read" && v.command) ||
			(v.operation !== "read" &&
				(!v.command || v.command.operation !== v.operation))
		) {
			c.addIssue({
				code: "custom",
				message: "Operation and explicit publication command must match",
			});
		}
	});
export type LeaseInput = z.infer<typeof leaseInput>;
/**
 * Branch heads or open pull requests of one granted repository, one bounded page at a
 * time, or whether one full commit SHA exists in it (`kind: "commit"` with `sha`).
 */
export const refsInput = bindingInput
	.extend({
		kind: z.enum(["branches", "pulls", "commit"]),
		page: z.number().int().min(1).max(10).default(1),
		sha: gitSha.optional(),
	})
	.strict()
	.superRefine((value, ctx) => {
		if ((value.kind === "commit") !== (value.sha !== undefined)) {
			ctx.addIssue({
				code: "custom",
				path: ["sha"],
				message: "sha is required for a commit lookup and only allowed there",
			});
		}
		if (value.kind === "commit" && value.page !== 1) {
			ctx.addIssue({
				code: "custom",
				path: ["page"],
				message: "A commit lookup has one page",
			});
		}
	});
export type RefsInput = z.infer<typeof refsInput>;
export interface BrokerPolicy {
	id: string;
	organizationId: string;
	projectId: string;
	nativeClientId: string;
	issuer: string;
	version: number;
	enabled: boolean;
	publishEnabled: boolean;
}
export interface OwnerGrant {
	id: string;
	brokerId: string;
	brokerVersion: number;
	ownerUserId: string | null;
	/** Set instead of ownerUserId for a customer of the service project. */
	customerIssuer?: string | null;
	customerSubject?: string | null;
	clientId: string;
	tenantId: string;
	repositoryId: string | null;

	version: number;
	permissions: string[];
	status: string;
	expiresAt: Date;
}
export function hashBrokerSecret(secret: string): string {
	return createHash("sha256").update(secret).digest("hex");
}
export function equalBrokerSecret(secret: string, hash: string): boolean {
	const actual = Buffer.from(hashBrokerSecret(secret), "hex");
	const expected = Buffer.from(hash, "hex");
	return actual.length === expected.length && timingSafeEqual(actual, expected);
}
export function canonicalGitHubUrl(fullName: string): string {
	if (
		!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(fullName) ||
		fullName.split("/").some((v) => v === "." || v === "..")
	) {
		throw new Error("Invalid GitHub repository");
	}
	return `https://github.com/${fullName}.git`;
}
export function assertRepositoryGrant(
	b: BrokerPolicy,
	g: OwnerGrant,
	i: z.infer<typeof bindingInput>,
	now = Date.now(),
): void {
	const owner = g.customerSubject
		? { issuer: g.customerIssuer, subject: g.customerSubject }
		: { issuer: b.issuer, subject: g.ownerUserId };
	if (
		!b.enabled ||
		g.brokerId !== b.id ||
		g.brokerVersion !== b.version ||
		g.clientId !== b.nativeClientId ||
		g.status !== "active" ||
		g.expiresAt.getTime() <= now ||
		owner.subject !== i.identity.subject ||
		owner.issuer !== i.identity.issuer ||
		g.tenantId !== i.tenantId ||
		g.repositoryId !== i.repositoryId ||
		g.id !== i.authorizationId ||
		g.version !== i.version
	) {
		throw new Error("Repository authorization denied");
	}
}
export function assertLeasePermission(
	b: BrokerPolicy,
	g: OwnerGrant,
	i: LeaseInput,
): void {
	assertRepositoryGrant(b, g, i);
	if (
		!g.permissions.includes("read") ||
		(i.operation !== "read" &&
			(!b.publishEnabled || !g.permissions.includes("publish")))
	) {
		throw new Error("Repository operation denied");
	}
}
export function taskBindingKey(broker: string, task: string): string {
	return hashBrokerSecret(JSON.stringify([broker, task]));
}
export function taskScopeHash(i: LeaseInput): string {
	return hashBrokerSecret(
		JSON.stringify([
			i.identity.issuer,
			i.identity.subject,
			i.tenantId,
			i.repositoryId,
			i.authorizationId,
			i.version,
			i.revision,
		]),
	);
}
export function commandHash(i: LeaseInput): string | null {
	return i.command ? hashBrokerSecret(JSON.stringify(i.command)) : null;
}
