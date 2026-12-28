import { Octokit } from "@octokit/rest";

import {
	getGitHubAppInstallationToken,
	getGitHubToken,
	RepositoryProvider,
} from "@meetploy/db";
import { logger } from "@meetploy/logger";

import {
	type CloneCredentials,
	type HeadCommit,
	type Repository,
	type ResolvedRef,
	type SourceFileReader,
	type SourceProvider,
	SourceAuthError,
} from "./types.js";

interface OctokitTreeFile {
	path?: string;
	type?: string;
}

export function splitFullName(fullName: string): {
	owner: string;
	repo: string;
} {
	const [owner, repo] = fullName.split("/");
	return { owner, repo };
}

async function resolveTagSha(
	octokit: Octokit,
	owner: string,
	repo: string,
	tag: string,
): Promise<string> {
	const { data: tagRef } = await octokit.rest.git.getRef({
		owner,
		repo,
		ref: `tags/${tag}`,
	});
	// Tags can be lightweight (pointing directly to commit) or annotated (pointing to tag object)
	return tagRef.object.type === "tag"
		? (
				await octokit.rest.git.getTag({
					owner,
					repo,
					tag_sha: tagRef.object.sha,
				})
			).data.object.sha
		: tagRef.object.sha;
}

async function resolveTag(
	octokit: Octokit,
	owner: string,
	repo: string,
	tag: string,
	refType: ResolvedRef["refType"],
): Promise<ResolvedRef> {
	const sha = await resolveTagSha(octokit, owner, repo, tag);
	const { data: commit } = await octokit.rest.repos.getCommit({
		owner,
		repo,
		ref: sha,
	});
	return { sha, branch: tag, message: commit.commit.message, refType };
}

/**
 * Resolves a commit SHA (full or short), branch, tag, or GitHub
 * commit/tree/release URL to a commit.
 */
export async function resolveRefToCommit(
	octokit: Octokit,
	owner: string,
	repo: string,
	ref: string,
): Promise<ResolvedRef> {
	const urlPatterns = [
		// https://github.com/owner/repo/commit/sha
		/github\.com\/[^/]+\/[^/]+\/commit\/([a-f0-9]+)/i,
		// https://github.com/owner/repo/tree/branch
		/github\.com\/[^/]+\/[^/]+\/tree\/(.+?)(?:\/|$)/i,
		// https://github.com/owner/repo/releases/tag/tagname
		/github\.com\/[^/]+\/[^/]+\/releases\/tag\/(.+?)(?:\/|$)/i,
	];

	for (let i = 0; i < urlPatterns.length; i++) {
		const match = ref.match(urlPatterns[i]);
		if (!match) {
			continue;
		}
		const extractedRef = match[1];
		if (i === 0) {
			const result = await resolveRefToCommit(
				octokit,
				owner,
				repo,
				extractedRef,
			);
			return { ...result, refType: "url" };
		}
		if (i === 1) {
			try {
				const { data: branchData } = await octokit.rest.repos.getBranch({
					owner,
					repo,
					branch: extractedRef,
				});
				return {
					sha: branchData.commit.sha,
					branch: extractedRef,
					message: branchData.commit.commit.message,
					refType: "url",
				};
			} catch {
				// May be a tag, try that next
				return await resolveTag(octokit, owner, repo, extractedRef, "url");
			}
		}
		return await resolveTag(octokit, owner, repo, extractedRef, "url");
	}

	if (/^[a-f0-9]{40}$/i.test(ref)) {
		const { data: commit } = await octokit.rest.repos.getCommit({
			owner,
			repo,
			ref,
		});
		return {
			sha: ref,
			branch: "manual",
			message: commit.commit.message,
			refType: "sha",
		};
	}

	if (/^[a-f0-9]{7,12}$/i.test(ref)) {
		try {
			const { data: commit } = await octokit.rest.repos.getCommit({
				owner,
				repo,
				ref,
			});
			return {
				sha: commit.sha,
				branch: "manual",
				message: commit.commit.message,
				refType: "sha",
			};
		} catch {
			// Not a valid SHA, continue to branch/tag resolution
		}
	}

	try {
		const { data: branchData } = await octokit.rest.repos.getBranch({
			owner,
			repo,
			branch: ref,
		});
		return {
			sha: branchData.commit.sha,
			branch: ref,
			message: branchData.commit.commit.message,
			refType: "branch",
		};
	} catch {
		// Not a branch, try as tag
	}

	try {
		return await resolveTag(octokit, owner, repo, ref, "tag");
	} catch {
		// Not a tag either
	}

	throw new Error(
		`Could not resolve ref "${ref}". Make sure it's a valid commit SHA, branch name, tag name, or GitHub URL.`,
	);
}

export async function fetchGitHubTreeFiles(
	octokit: Octokit,
	owner: string,
	repo: string,
	ref: string,
): Promise<string[]> {
	const { data: tree } = await octokit.rest.git.getTree({
		owner,
		repo,
		tree_sha: ref,
		recursive: "true",
	});
	if (tree.truncated) {
		// We need a complete file list to know which ploy.yamls exist; a
		// partial list would silently miss projects.
		throw new Error(
			`GitHub tree response was truncated for ${owner}/${repo}@${ref}; cannot reliably detect ploy.yaml files.`,
		);
	}
	return (tree.tree as OctokitTreeFile[])
		.filter((entry) => entry.type === "blob" && typeof entry.path === "string")
		.map((entry) => entry.path as string);
}

export async function fetchGitHubFileContent(
	octokit: Octokit,
	owner: string,
	repo: string,
	path: string,
	ref: string,
): Promise<string | null> {
	try {
		const { data } = await octokit.rest.repos.getContent({
			owner,
			repo,
			path,
			ref,
		});
		if (Array.isArray(data) || data.type !== "file" || !("content" in data)) {
			return null;
		}
		const buf = Buffer.from(data.content, data.encoding as BufferEncoding);
		return buf.toString("utf-8");
	} catch (err) {
		logger.warn("Failed to fetch file content from GitHub", {
			owner,
			repo,
			path,
			ref,
			error: err instanceof Error ? err.message : String(err),
		});
		return null;
	}
}

export function createGitHubFileReader(
	octokit: Octokit,
	owner: string,
	repo: string,
): SourceFileReader {
	return {
		listFiles: (ref) => fetchGitHubTreeFiles(octokit, owner, repo, ref),
		readFile: (path, ref) =>
			fetchGitHubFileContent(octokit, owner, repo, path, ref),
	};
}

/**
 * Token used to clone a repository for a build. Prefers a short-lived GitHub App
 * installation token narrowed to this one repository with read-only contents, so
 * code running in the build can't push or reach other repositories. Falls back
 * to the owner's OAuth token when the App can't mint one (e.g. not configured).
 */
export async function resolveGitHubCloneToken(repository: {
	id: string;
	userId: string | null;
}): Promise<string | null> {
	try {
		const appToken = await getGitHubAppInstallationToken(repository.id, {
			readOnly: true,
		});
		if (appToken) {
			return appToken;
		}
	} catch (error) {
		logger.warn("Could not mint a scoped clone token, using OAuth token", {
			repositoryId: repository.id,
			error: error instanceof Error ? error.message : String(error),
		});
	}
	return await getGitHubToken(repository.userId);
}

const GITHUB_CLONE_HOST = "github.com";

export class GitHubSourceProvider implements SourceProvider {
	public readonly provider = RepositoryProvider.GITHUB;
	private octokitPromise: Promise<Octokit> | null = null;

	public constructor(
		private readonly repository: Repository,
		private readonly userId?: string,
	) {}

	private get owner() {
		return splitFullName(this.repository.fullName).owner;
	}

	private get repo() {
		return splitFullName(this.repository.fullName).repo;
	}

	/** API token: the acting user's OAuth token, else the App installation. */
	private async apiToken(): Promise<string> {
		const userToken = this.userId ? await getGitHubToken(this.userId) : null;
		if (userToken) {
			return userToken;
		}
		const appToken = await getGitHubAppInstallationToken(
			this.repository.id,
		).catch(() => null);
		if (appToken) {
			return appToken;
		}
		const ownerToken = this.userId
			? null
			: await getGitHubToken(this.repository.userId);
		if (ownerToken) {
			return ownerToken;
		}
		throw new SourceAuthError();
	}

	private octokit(): Promise<Octokit> {
		this.octokitPromise ??= this.apiToken().then(
			(auth) => new Octokit({ auth }),
		);
		return this.octokitPromise;
	}

	/**
	 * Credentials are only ever sent to github.com, so a tampered `cloneUrl`
	 * can never receive the installation or owner token.
	 */
	private get cloneUrl(): string {
		const url = new URL(this.repository.cloneUrl);
		if (url.protocol !== "https:" || url.host !== GITHUB_CLONE_HOST) {
			throw new Error(
				`Refusing to clone GitHub repository ${this.repository.id} from a non-GitHub host`,
			);
		}
		return url.toString();
	}

	public async getCloneCredentials(): Promise<CloneCredentials> {
		const cloneUrl = this.cloneUrl;
		const token = await resolveGitHubCloneToken(this.repository);
		if (!token) {
			throw new SourceAuthError();
		}
		return {
			cloneUrl,
			username: "x-access-token",
			token,
		};
	}

	public async getAuthenticatedCloneUrl(options: {
		permissions: ("read" | "write")[];
	}): Promise<string> {
		const token = options.permissions.includes("write")
			? ((await getGitHubAppInstallationToken(this.repository.id).catch(
					() => null,
				)) ?? (await getGitHubToken(this.userId ?? this.repository.userId)))
			: (await this.getCloneCredentials()).token;
		if (!token) {
			throw new SourceAuthError();
		}
		const url = new URL(this.cloneUrl);
		url.username = "x-access-token";
		url.password = token;
		return url.toString();
	}

	public async getHeadCommit(branch?: string): Promise<HeadCommit | null> {
		const octokit = await this.octokit();
		const { data: commits } = await octokit.rest.repos.listCommits({
			owner: this.owner,
			repo: this.repo,
			per_page: 1,
			...(branch ? { sha: branch } : {}),
		});
		const [commit] = commits;
		return commit ? { sha: commit.sha, message: commit.commit.message } : null;
	}

	public async resolveRef(ref: string): Promise<ResolvedRef> {
		return await resolveRefToCommit(
			await this.octokit(),
			this.owner,
			this.repo,
			ref,
		);
	}

	public getFileReader(): SourceFileReader {
		return {
			listFiles: async (ref) =>
				await fetchGitHubTreeFiles(
					await this.octokit(),
					this.owner,
					this.repo,
					ref,
				),
			readFile: async (path, ref) =>
				await fetchGitHubFileContent(
					await this.octokit(),
					this.owner,
					this.repo,
					path,
					ref,
				),
		};
	}

	public async setDefaultBranch(): Promise<void> {
		// GitHub's default branch is managed on GitHub; Ploy only tracks which
		// branch it treats as production.
	}

	public getDisplayUrl(): string {
		return this.repository.url;
	}
}
