import { z } from "zod";

import { canonicalGitHubUrl } from "./repository-broker-policy.js";

import type { CustomerApp } from "./repository-broker-customer-app.js";
import type { RepositoryBrokerCustomerGithub } from "@meetploy/db";

const API = "https://api.github.com";
const PER_PAGE = 100;
/** Bounds one listing; the page tells the customer when it was reached. */
const MAX_INSTALLATIONS = 20;
const MAX_REPOSITORY_PAGES = 10;

const id = z.number().int().positive();
const installationsResponse = z.object({
	installations: z.array(
		z.object({
			id,
			app_id: id,
			suspended_at: z.string().nullish(),
		}),
	),
});
const repositoriesResponse = z.object({
	total_count: z.number().int().nonnegative(),
	repositories: z.array(
		z.object({
			id,
			full_name: z.string(),
			private: z.boolean(),
			default_branch: z.string().min(1),
			archived: z.boolean().optional(),
			permissions: z
				.object({ pull: z.boolean().optional(), push: z.boolean().optional() })
				.optional(),
		}),
	),
});

export interface SelectableRepository {
	id: number;
	installationId: number;
	fullName: string;
	private: boolean;
	defaultBranch: string;
}

async function get(token: string, path: string): Promise<Response> {
	return await fetch(`${API}${path}`, {
		headers: {
			Authorization: `Bearer ${token}`,
			Accept: "application/vnd.github+json",
			"X-GitHub-Api-Version": "2022-11-28",
		},
		signal: AbortSignal.timeout(10000),
		redirect: "error",
	});
}
async function getJson<T extends z.ZodType>(
	token: string,
	path: string,
	schema: T,
): Promise<z.infer<T>> {
	const response = await get(token, path);
	if (!response.ok) {
		throw new Error("GitHub request failed");
	}
	return schema.parse(await response.json());
}

export function gitHubCallbackUrl(issuer: string): string {
	return `${issuer}/repository-broker/customer/callback`;
}
export function gitHubAuthorizeUrl(
	app: CustomerApp,
	input: { callbackUrl: string; state: string; codeChallenge: string },
): string {
	const url = new URL("https://github.com/login/oauth/authorize");
	url.search = new URLSearchParams({
		client_id: app.clientId,
		redirect_uri: input.callbackUrl,
		state: input.state,
		code_challenge: input.codeChallenge,
		code_challenge_method: "S256",
		prompt: "select_account",
	}).toString();
	return url.toString();
}

/** The GitHub user proves their identity to GitHub; the code only works with our verifier. */
export async function exchangeGitHubCode(
	app: CustomerApp,
	input: { code: string; codeVerifier: string; callbackUrl: string },
): Promise<string> {
	const response = await fetch("https://github.com/login/oauth/access_token", {
		method: "POST",
		headers: {
			Accept: "application/json",
			"Content-Type": "application/json",
		},
		body: JSON.stringify({
			client_id: app.clientId,
			client_secret: app.clientSecret,
			code: input.code,
			redirect_uri: input.callbackUrl,
			code_verifier: input.codeVerifier,
		}),
		signal: AbortSignal.timeout(10000),
		redirect: "error",
	});
	if (!response.ok) {
		throw new Error("GitHub code exchange failed");
	}
	// Without an expiry the App has "Expire user authorization tokens" off.
	return z
		.object({
			access_token: z.string().min(1).max(1024),
			token_type: z.literal("bearer"),
			expires_in: z.number().int().positive().max(28800),
		})
		.parse(await response.json()).access_token;
}
/**
 * Ends one user token at GitHub; false when GitHub did not confirm it. It leaves
 * the user's authorization of the App alone, which other connections rely on.
 */
export async function revokeGitHubUserToken(
	app: CustomerApp,
	token: string,
): Promise<boolean> {
	const response = await fetch(`${API}/applications/${app.clientId}/token`, {
		method: "DELETE",
		headers: {
			Authorization: `Basic ${Buffer.from(`${app.clientId}:${app.clientSecret}`).toString("base64")}`,
			Accept: "application/vnd.github+json",
			"X-GitHub-Api-Version": "2022-11-28",
			"Content-Type": "application/json",
		},
		body: JSON.stringify({ access_token: token }),
		signal: AbortSignal.timeout(10000),
		redirect: "error",
	}).catch(() => null);
	// GitHub answers 404 or 422 for a token that has already ended.
	return !!response && [204, 404, 422].includes(response.status);
}
export async function gitHubUser(token: string) {
	return await getJson(
		token,
		"/user",
		z.object({ id, login: z.string().regex(/^[A-Za-z0-9_-]{1,100}$/) }),
	);
}

/**
 * Repositories GitHub says this user can access through this App's installations.
 * This list is the only source of installation and repository IDs in the flow.
 */
export async function selectableRepositories(
	token: string,
	app: CustomerApp,
	publish: boolean,
): Promise<{ repositories: SelectableRepository[]; truncated: boolean }> {
	const installations = (
		await getJson(
			token,
			`/user/installations?per_page=${PER_PAGE}`,
			installationsResponse,
		)
	).installations.filter(
		(i) => String(i.app_id) === app.appId && !i.suspended_at,
	);
	let truncated = installations.length > MAX_INSTALLATIONS;
	const repositories: SelectableRepository[] = [];
	for (const installation of installations.slice(0, MAX_INSTALLATIONS)) {
		for (let page = 1; ; page++) {
			const result = await getJson(
				token,
				`/user/installations/${installation.id}/repositories?per_page=${PER_PAGE}&page=${page}`,
				repositoriesResponse,
			);
			for (const r of result.repositories) {
				if (
					(publish ? r.permissions?.push : r.permissions?.pull) !== true ||
					(publish && r.archived)
				) {
					continue;
				}
				canonicalGitHubUrl(r.full_name);
				repositories.push({
					id: r.id,
					installationId: installation.id,
					fullName: r.full_name,
					private: r.private,
					defaultBranch: r.default_branch,
				});
			}
			if (
				result.repositories.length < PER_PAGE ||
				page * PER_PAGE >= result.total_count
			) {
				break;
			}
			if (page === MAX_REPOSITORY_PAGES) {
				truncated = true;
				break;
			}
		}
	}
	return { repositories, truncated };
}

/**
 * Asks GitHub, with the token about to be handed out, whether the token still
 * reaches the connected repository and whether the GitHub user who connected it
 * still has access. False is GitHub's answer; anything unclear throws.
 */
export async function confirmRepositoryAccess(
	token: string,
	connected: RepositoryBrokerCustomerGithub,
	publish: boolean,
): Promise<{ allowed: boolean; defaultBranch: string | null }> {
	const denied = { allowed: false, defaultBranch: null };
	const repository = await get(token, `/repos/${connected.fullName}`);
	if (repository.status === 404) {
		return denied;
	}
	if (!repository.ok) {
		throw new Error("GitHub repository check failed");
	}
	const current = z
		.object({
			id,
			full_name: z.string(),
			default_branch: z.string().min(1),
		})
		.parse(await repository.json());
	if (
		current.id !== connected.repositoryId ||
		current.full_name.toLowerCase() !== connected.fullName.toLowerCase()
	) {
		return denied;
	}
	const response = await get(
		token,
		`/repos/${connected.fullName}/collaborators/${encodeURIComponent(connected.login)}/permission`,
	);
	if (response.status === 404) {
		return denied;
	}
	if (!response.ok) {
		throw new Error("GitHub permission check failed");
	}
	const permission = z
		.object({
			permission: z.string(),
			user: z.object({ id }).nullable(),
		})
		.parse(await response.json());
	return {
		allowed:
			permission.user?.id === connected.userId &&
			(publish ? ["admin", "write"] : ["admin", "write", "read"]).includes(
				permission.permission,
			),
		defaultBranch: current.default_branch,
	};
}
