import { HTTPException } from "hono/http-exception";

import { redisClient } from "@meetploy/cache";
import { logger } from "@meetploy/logger";
import {
	issueSelectedRepositoryCredential,
	revokeSelectedRepositoryCredential,
} from "@meetploy/source";

import {
	isCustomerGrant,
	recheckCustomerAccess,
} from "./repository-broker-customer-access.js";
import { gitBranch, gitSha } from "./repository-broker-policy.js";
import {
	authorizeRepository,
	grantCredentialApp,
	selectedRepository,
} from "./repository-broker.js";

import type { RefsInput } from "./repository-broker-policy.js";
import type { serviceRepositoryBroker } from "@meetploy/db";

type Broker = typeof serviceRepositoryBroker.$inferSelect;

/** Entries per page; pages are capped at 10 by the input schema. */
export const REFS_PER_PAGE = { branches: 100, pulls: 50 } as const;
/** Ref lookups per account (broker + owner) per minute. */
export const REFS_RATE_LIMIT_PER_MINUTE = 30;

export interface BranchRef {
	name: string;
	sha: string;
}
export interface PullRef {
	number: number;
	title: string;
	headRef: string;
	headSha: string;
	baseRef: string;
	draft: boolean;
	crossRepository: boolean;
}
export interface RepositoryRefs {
	repositoryId: string;
	kind: "branches" | "pulls" | "commit";
	page: number;
	nextPage: number | null;
	defaultBranch: string | null;
	refs?: BranchRef[];
	pulls?: PullRef[];
	/** kind "commit": the commit when it exists in the repository, else null. */
	commit?: { sha: string } | null;
}
export interface RefsDependencies {
	rateLimit?: (scope: string) => Promise<void>;
	fetch?: typeof fetch;
}

const rateScript =
	"local n=redis.call('INCRBY',KEYS[1],ARGV[1]); if n==tonumber(ARGV[1]) then redis.call('EXPIRE',KEYS[1],120) end; return n";

/** Fixed one-minute window in Redis; fails closed when admission cannot be checked. */
export async function repositoryRefsRateLimit(scope: string, now = Date.now()) {
	let timeout: ReturnType<typeof setTimeout> | undefined;
	try {
		const count = Number(
			await Promise.race([
				redisClient.eval(
					rateScript,
					1,
					`repository-broker:refs:${scope}:${Math.floor(now / 60000)}`,
					1,
				),
				new Promise<never>((_, reject) => {
					timeout = setTimeout(() => reject(new Error("timeout")), 2000);
				}),
			]),
		);
		if (!Number.isFinite(count) || count > REFS_RATE_LIMIT_PER_MINUTE) {
			throw new HTTPException(429, {
				message:
					"Repository ref lookup rate limit exceeded; try again in a minute",
			});
		}
	} catch (error) {
		if (error instanceof HTTPException) {
			throw error;
		}
		throw new HTTPException(503, {
			message: "Repository ref lookup admission unavailable",
		});
	} finally {
		clearTimeout(timeout);
	}
}

function plainTitle(value: unknown): string {
	const text = typeof value === "string" ? value : "";
	return Array.from(text)
		.map((c) => (c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127 ? " " : c))
		.slice(0, 200)
		.join("")
		.trim();
}

/**
 * Branch heads or open pull requests of one repository the account granted, for a
 * task's ref picker. Returns names and commit SHAs only: the short-lived read
 * credential is minted here, used for at most two GitHub requests and revoked before
 * returning; it never leaves this process. An unknown, unconnected, expired or
 * foreign grant fails exactly like a missing one (authorizeRepository).
 */
export async function listRepositoryRefs(
	b: Broker,
	input: RefsInput,
	deps: RefsDependencies = {},
): Promise<RepositoryRefs> {
	// Rate limit first, per account (broker + verified owner subject), so probing
	// unknown repositories counts against the same budget as real lookups.
	await (deps.rateLimit ?? repositoryRefsRateLimit)(
		`${b.id}:${input.identity.subject}`,
	);
	const { g } = await authorizeRepository(b, input);
	if (!g.permissions.includes("read")) {
		throw new HTTPException(403, {
			message: "Repository authorization denied",
		});
	}
	const { repo, installation } = await selectedRepository(g);
	const app = grantCredentialApp(b, g);
	let credential: { token: string };
	try {
		credential = app
			? await issueSelectedRepositoryCredential(
					installation.githubInstallationId,
					repo.githubId!,
					"refs",
					undefined,
					app,
				)
			: await issueSelectedRepositoryCredential(
					installation.githubInstallationId,
					repo.githubId!,
					"refs",
				);
	} catch {
		throw new HTTPException(503, {
			message: "Repository refs are unavailable right now",
		});
	}
	const fetcher = deps.fetch ?? fetch;
	try {
		if (isCustomerGrant(g)) {
			await recheckCustomerAccess(g, credential.token);
		}
		const api = `https://api.github.com/repos/${repo.fullName}`;
		const get = async (path: string) => {
			const response = await fetcher(`${api}${path}`, {
				headers: {
					Authorization: `Bearer ${credential.token}`,
					Accept: "application/vnd.github+json",
					"X-GitHub-Api-Version": "2022-11-28",
				},
				signal: AbortSignal.timeout(10000),
				redirect: "error",
			});
			if (!response.ok) {
				throw new HTTPException(502, {
					message: "GitHub did not return the repository refs",
				});
			}
			return {
				body: (await response.json()) as unknown,
				next: /rel="next"/.test(response.headers.get("link") ?? ""),
			};
		};
		const meta = (await get("")).body as {
			id?: number;
			full_name?: string;
			default_branch?: string;
		};
		if (
			meta.id !== repo.githubId ||
			meta.full_name?.toLowerCase() !== repo.fullName.toLowerCase()
		) {
			throw new HTTPException(403, { message: "Repository identity changed" });
		}
		const defaultBranch = gitBranch.safeParse(meta.default_branch).success
			? meta.default_branch!
			: null;
		const page = input.page;
		if (input.kind === "commit") {
			// Whether a pasted commit exists, before a task is created from it. GitHub
			// answers 404 or 422 for a SHA that is not a commit of this repository.
			const response = await fetcher(`${api}/commits/${input.sha}`, {
				headers: {
					Authorization: `Bearer ${credential.token}`,
					Accept: "application/vnd.github+json",
					"X-GitHub-Api-Version": "2022-11-28",
				},
				signal: AbortSignal.timeout(10000),
				redirect: "error",
			});
			const base = {
				repositoryId: input.repositoryId,
				kind: input.kind,
				page: 1,
				nextPage: null,
				defaultBranch,
			};
			if (response.status === 404 || response.status === 422) {
				return { ...base, commit: null };
			}
			if (!response.ok) {
				throw new HTTPException(502, {
					message: "GitHub did not return the commit",
				});
			}
			const body = (await response.json()) as { sha?: unknown };
			return {
				...base,
				commit: body.sha === input.sha ? { sha: input.sha! } : null,
			};
		}
		const per = REFS_PER_PAGE[input.kind];
		const base = {
			repositoryId: input.repositoryId,
			kind: input.kind,
			page,
			defaultBranch,
		};
		if (input.kind === "branches") {
			const { body, next } = await get(
				`/branches?per_page=${per}&page=${page}`,
			);
			const entries = Array.isArray(body) ? body.slice(0, per) : [];
			const refs = entries.flatMap((entry: unknown): BranchRef[] => {
				const e = entry as { name?: unknown; commit?: { sha?: unknown } };
				return gitBranch.safeParse(e.name).success &&
					gitSha.safeParse(e.commit?.sha).success
					? [{ name: e.name as string, sha: e.commit!.sha as string }]
					: [];
			});
			return { ...base, nextPage: next && page < 10 ? page + 1 : null, refs };
		}
		const { body, next } = await get(
			`/pulls?state=open&sort=updated&direction=desc&per_page=${per}&page=${page}`,
		);
		const entries = Array.isArray(body) ? body.slice(0, per) : [];
		const pulls = entries.flatMap((entry: unknown): PullRef[] => {
			const e = entry as {
				number?: unknown;
				title?: unknown;
				draft?: unknown;
				head?: { ref?: unknown; sha?: unknown; repo?: { id?: unknown } | null };
				base?: { ref?: unknown };
			};
			if (
				!Number.isSafeInteger(e.number) ||
				(e.number as number) <= 0 ||
				!gitBranch.safeParse(e.head?.ref).success ||
				!gitSha.safeParse(e.head?.sha).success ||
				!gitBranch.safeParse(e.base?.ref).success
			) {
				return [];
			}
			return [
				{
					number: e.number as number,
					title: plainTitle(e.title),
					headRef: e.head!.ref as string,
					headSha: e.head!.sha as string,
					baseRef: e.base!.ref as string,
					draft: e.draft === true,
					crossRepository: e.head?.repo?.id !== repo.githubId,
				},
			];
		});
		return { ...base, nextPage: next && page < 10 ? page + 1 : null, pulls };
	} catch (error) {
		throw error instanceof HTTPException
			? error
			: new HTTPException(502, {
					message: "GitHub did not return the repository refs",
				});
	} finally {
		await revokeRefsCredential(credential.token, b.id, input.repositoryId);
	}
}

let refsRevokeFailures = 0;
/** Ref-lookup credentials GitHub did not confirm as revoked since this process started. */
export function refsRevokeFailureCount(): number {
	return refsRevokeFailures;
}
/**
 * Revokes the lookup's credential. A failure is counted and logged (never with the
 * token): the credential then stays valid until GitHub expires it, within an hour.
 */
async function revokeRefsCredential(
	token: string,
	brokerId: string,
	repositoryId: string,
): Promise<void> {
	const revoked = await revokeSelectedRepositoryCredential(token).catch(
		() => false,
	);
	if (revoked) {
		return;
	}
	refsRevokeFailures++;
	logger.error(
		"Repository ref lookup credential was not revoked; it expires within an hour",
		{ brokerId, repositoryId, failures: refsRevokeFailures },
	);
}
