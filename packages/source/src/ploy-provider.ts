import { RepositoryProvider } from "@meetploy/db";

import { splitAuthenticatedUrl } from "./code-storage.js";

import type { PloyGitBackend } from "./backend.js";
import type {
	CloneCredentials,
	GitPermission,
	HeadCommit,
	Repository,
	ResolvedRef,
	SourceFileReader,
	SourceProvider,
} from "./types.js";

export class PloySourceProvider implements SourceProvider {
	public readonly provider = RepositoryProvider.PLOY;

	public constructor(
		private readonly repository: Repository,
		private readonly backend: PloyGitBackend,
	) {}

	private get repoId(): string {
		if (!this.repository.storageRepoId) {
			throw new Error(
				`Repository ${this.repository.id} has no Ploy Git repository`,
			);
		}
		return this.repository.storageRepoId;
	}

	public async getAuthenticatedCloneUrl(options: {
		permissions: GitPermission[];
		ttlSeconds: number;
	}): Promise<string> {
		return await this.backend.getRemoteUrl(this.repoId, options);
	}

	public async getCloneCredentials(options: {
		ttlSeconds: number;
	}): Promise<CloneCredentials> {
		return splitAuthenticatedUrl(
			await this.getAuthenticatedCloneUrl({
				permissions: ["read"],
				ttlSeconds: options.ttlSeconds,
			}),
		);
	}

	public async getHeadCommit(branch?: string): Promise<HeadCommit | null> {
		const [commit] = await this.backend.listCommits(this.repoId, {
			branch: branch ?? this.repository.defaultBranch,
			limit: 1,
		});
		return commit ?? null;
	}

	public async resolveRef(ref: string): Promise<ResolvedRef> {
		const trimmed = ref.trim();
		if (/^[a-f0-9]{7,40}$/i.test(trimmed)) {
			const commit = await this.backend.getCommit(this.repoId, trimmed);
			if (commit) {
				return {
					sha: commit.sha,
					branch: "manual",
					message: commit.message,
					refType: "sha",
				};
			}
		}

		const branchName = trimmed.replace(/^refs\/heads\//, "");
		const branches = await this.backend.listBranches(this.repoId);
		const branch = branches.find((candidate) => candidate.name === branchName);
		if (branch) {
			const commit = await this.backend.getCommit(this.repoId, branch.headSha);
			return {
				sha: branch.headSha,
				branch: branch.name,
				message: commit?.message ?? null,
				refType: "branch",
			};
		}

		const tagName = trimmed.replace(/^refs\/tags\//, "");
		const tagged = await this.backend.getCommit(
			this.repoId,
			`refs/tags/${tagName}`,
		);
		if (tagged) {
			return {
				sha: tagged.sha,
				branch: tagName,
				message: tagged.message,
				refType: "tag",
			};
		}

		throw new Error(
			`Could not resolve ref "${ref}". Make sure it's a valid commit SHA, branch name, or tag name.`,
		);
	}

	public getFileReader(): SourceFileReader {
		return {
			listFiles: (ref) => this.backend.listFiles(this.repoId, ref),
			readFile: (path, ref) => this.backend.readFile(this.repoId, path, ref),
		};
	}

	public async setDefaultBranch(): Promise<void> {
		// The hosted repository has no notion of production; Ploy's
		// `repository.defaultBranch` is authoritative.
	}

	public getDisplayUrl(): string {
		return this.repository.cloneUrl;
	}
}
