import { httpClient } from "@/lib/http-client.js";

const VERCEL_API = "https://api.vercel.com";

/** Vercel returns at most 100 items per page; cap the sweep so a huge account
 * can't hold a request open indefinitely. */
const PAGE_SIZE = 100;
const MAX_PAGES = 10;

export class VercelApiError extends Error {
	readonly status: number;

	constructor(status: number, message: string) {
		super(message);
		this.name = "VercelApiError";
		this.status = status;
	}
}

export interface VercelUser {
	id: string;
	username: string;
	email: string | null;
	name: string | null;
}

export interface VercelTeam {
	id: string;
	slug: string;
	name: string;
}

export interface VercelGitLink {
	type: string;
	org: string;
	repo: string;
	repoId: number | null;
	productionBranch: string | null;
}

export interface VercelProject {
	id: string;
	name: string;
	framework: string | null;
	buildCommand: string | null;
	installCommand: string | null;
	devCommand: string | null;
	outputDirectory: string | null;
	rootDirectory: string | null;
	nodeVersion: string | null;
	link: VercelGitLink | null;
	updatedAt: number | null;
}

/** Vercel env var types. `sensitive` values are never returned by the API,
 * even with `decrypt=true`. */
export type VercelEnvType =
	| "system"
	| "secret"
	| "encrypted"
	| "plain"
	| "sensitive";

export interface VercelEnv {
	id: string;
	key: string;
	value: string | null;
	type: VercelEnvType;
	target: string[];
	gitBranch: string | null;
}

export interface VercelDomain {
	name: string;
	apexName: string | null;
	verified: boolean;
	redirect: string | null;
}

interface RawGitLink {
	type?: unknown;
	org?: unknown;
	repo?: unknown;
	repoId?: unknown;
	productionBranch?: unknown;
	// GitLab/Bitbucket use different field names for the namespace.
	projectNamespace?: unknown;
	projectName?: unknown;
	owner?: unknown;
	slug?: unknown;
}

interface RawProject {
	id?: unknown;
	name?: unknown;
	framework?: unknown;
	buildCommand?: unknown;
	installCommand?: unknown;
	devCommand?: unknown;
	outputDirectory?: unknown;
	rootDirectory?: unknown;
	nodeVersion?: unknown;
	link?: RawGitLink | null;
	updatedAt?: unknown;
}

function str(value: unknown): string | null {
	return typeof value === "string" && value.length > 0 ? value : null;
}

function num(value: unknown): number | null {
	return typeof value === "number" && Number.isFinite(value) ? value : null;
}

async function vercelFetch<T>(
	token: string,
	path: string,
	teamId?: string | null,
): Promise<T> {
	const url = new URL(path, VERCEL_API);
	if (teamId) {
		url.searchParams.set("teamId", teamId);
	}

	const response = await httpClient(url.toString(), {
		headers: { Authorization: `Bearer ${token}` },
	});

	if (!response.ok) {
		const body = await response.text();
		let message = `Vercel API request failed with status ${String(response.status)}`;
		try {
			const parsed = JSON.parse(body) as { error?: { message?: string } };
			if (parsed.error?.message) {
				message = parsed.error.message;
			}
		} catch {
			// Non-JSON error body; keep the generic message.
		}
		throw new VercelApiError(response.status, message);
	}

	return (await response.json()) as T;
}

export async function getVercelUser(token: string): Promise<VercelUser> {
	const data = await vercelFetch<{ user?: Record<string, unknown> }>(
		token,
		"/v2/user",
	);
	const user = data.user ?? {};
	return {
		id: str(user.id) ?? "",
		username: str(user.username) ?? "",
		email: str(user.email),
		name: str(user.name),
	};
}

export async function listVercelTeams(token: string): Promise<VercelTeam[]> {
	const data = await vercelFetch<{ teams?: Record<string, unknown>[] }>(
		token,
		`/v2/teams?limit=${String(PAGE_SIZE)}`,
	);
	return (data.teams ?? []).flatMap((team) => {
		const id = str(team.id);
		if (!id) {
			return [];
		}
		return [
			{
				id,
				slug: str(team.slug) ?? id,
				name: str(team.name) ?? str(team.slug) ?? id,
			},
		];
	});
}

/**
 * Normalizes a Vercel project's git link. Only GitHub links carry the fields
 * Ploy needs (owner, repo, numeric repo id); other providers are returned with
 * their `type` so callers can explain why the project can't be migrated.
 */
function normalizeGitLink(
	link: RawGitLink | null | undefined,
): VercelGitLink | null {
	if (!link || typeof link !== "object") {
		return null;
	}

	const type = str(link.type) ?? "unknown";
	const org = str(link.org) ?? str(link.projectNamespace) ?? str(link.owner);
	const repo = str(link.repo) ?? str(link.projectName) ?? str(link.slug);

	if (!org || !repo) {
		return null;
	}

	return {
		type,
		org,
		repo,
		repoId: num(link.repoId),
		productionBranch: str(link.productionBranch),
	};
}

function normalizeProject(raw: RawProject): VercelProject | null {
	const id = str(raw.id);
	const name = str(raw.name);
	if (!id || !name) {
		return null;
	}

	return {
		id,
		name,
		framework: str(raw.framework),
		buildCommand: str(raw.buildCommand),
		installCommand: str(raw.installCommand),
		devCommand: str(raw.devCommand),
		outputDirectory: str(raw.outputDirectory),
		rootDirectory: str(raw.rootDirectory),
		nodeVersion: str(raw.nodeVersion),
		link: normalizeGitLink(raw.link),
		updatedAt: num(raw.updatedAt),
	};
}

export async function listVercelProjects(
	token: string,
	teamId?: string | null,
): Promise<VercelProject[]> {
	const projects: VercelProject[] = [];
	let until: number | null = null;

	for (let page = 0; page < MAX_PAGES; page++) {
		const query = new URLSearchParams({ limit: String(PAGE_SIZE) });
		if (until !== null) {
			query.set("until", String(until));
		}

		const data: {
			projects?: RawProject[];
			pagination?: { next?: number | null };
		} = await vercelFetch(token, `/v10/projects?${query.toString()}`, teamId);

		for (const raw of data.projects ?? []) {
			const project = normalizeProject(raw);
			if (project) {
				projects.push(project);
			}
		}

		const next = data.pagination?.next;
		if (typeof next !== "number") {
			break;
		}
		until = next;
	}

	return projects;
}

export async function getVercelProject(
	token: string,
	projectId: string,
	teamId?: string | null,
): Promise<VercelProject> {
	const raw = await vercelFetch<RawProject>(
		token,
		`/v9/projects/${encodeURIComponent(projectId)}`,
		teamId,
	);
	const project = normalizeProject(raw);
	if (!project) {
		throw new VercelApiError(404, "Vercel project not found");
	}
	return project;
}

/**
 * Lists a project's environment variables. Encrypted values are NOT returned
 * here — the list endpoint hands back ciphertext even with `decrypt=true`, so
 * callers must resolve each value with {@link getVercelEnvValue}.
 */
export async function listVercelProjectEnv(
	token: string,
	projectId: string,
	teamId?: string | null,
): Promise<VercelEnv[]> {
	const data = await vercelFetch<{ envs?: Record<string, unknown>[] }>(
		token,
		`/v10/projects/${encodeURIComponent(projectId)}/env`,
		teamId,
	);

	return (data.envs ?? []).flatMap((env) => {
		const key = str(env.key);
		if (!key) {
			return [];
		}
		const target = Array.isArray(env.target)
			? env.target.filter((entry): entry is string => typeof entry === "string")
			: [];
		return [
			{
				id: str(env.id) ?? key,
				key,
				value: typeof env.value === "string" ? env.value : null,
				type: (str(env.type) ?? "encrypted") as VercelEnvType,
				target,
				gitBranch: str(env.gitBranch),
			},
		];
	});
}

/**
 * Reads one environment variable's decrypted value. This single-variable
 * endpoint is the only one Vercel actually decrypts through; values marked
 * `sensitive` are never returned and come back as null.
 */
export async function getVercelEnvValue(
	token: string,
	projectId: string,
	envId: string,
	teamId?: string | null,
): Promise<string | null> {
	const data = await vercelFetch<Record<string, unknown>>(
		token,
		`/v1/projects/${encodeURIComponent(projectId)}/env/${encodeURIComponent(envId)}`,
		teamId,
	);
	return typeof data.value === "string" ? data.value : null;
}

export async function listVercelProjectDomains(
	token: string,
	projectId: string,
	teamId?: string | null,
): Promise<VercelDomain[]> {
	const data = await vercelFetch<{ domains?: Record<string, unknown>[] }>(
		token,
		`/v9/projects/${encodeURIComponent(projectId)}/domains?limit=${String(PAGE_SIZE)}`,
		teamId,
	);

	return (data.domains ?? []).flatMap((domain) => {
		const name = str(domain.name);
		if (!name) {
			return [];
		}
		return [
			{
				name,
				apexName: str(domain.apexName),
				verified: domain.verified === true,
				redirect: str(domain.redirect),
			},
		];
	});
}
