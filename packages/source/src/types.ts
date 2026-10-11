import type { tables } from "@meetploy/db";
import type { RepositoryProvider } from "@meetploy/db";

export type Repository = typeof tables.repository.$inferSelect;

export type GitPermission = "read" | "write";

export interface ResolvedRef {
	sha: string;
	branch: string;
	message: string | null;
	refType: "sha" | "branch" | "tag" | "url";
}

export interface HeadCommit {
	sha: string;
	message: string;
}

/** Reads repository content without cloning (used to detect ploy.yaml files). */
export interface SourceFileReader {
	/** Every file path (blobs only) at `ref`. */
	listFiles: (ref: string) => Promise<string[]>;
	/** File content at `ref`, or null when missing or unreadable. */
	readFile: (path: string, ref: string) => Promise<string | null>;
}

export interface CloneCredentials {
	/** Remote URL without credentials. */
	cloneUrl: string;
	username: string;
	token: string;
}

export interface SourceProvider {
	readonly provider: RepositoryProvider;
	/** Remote URL with an embedded short-lived credential. Never log it. */
	getAuthenticatedCloneUrl: (options: {
		permissions: GitPermission[];
		ttlSeconds: number;
	}) => Promise<string>;
	/** Clone URL plus credentials, passed to git without persisting them. */
	getCloneCredentials: (options: {
		ttlSeconds: number;
	}) => Promise<CloneCredentials>;
	/** Newest commit on `branch` (default branch when omitted); null when empty. */
	getHeadCommit: (branch?: string) => Promise<HeadCommit | null>;
	resolveRef: (ref: string) => Promise<ResolvedRef>;
	getFileReader: () => SourceFileReader;
	setDefaultBranch: (branch: string) => Promise<void>;
	getDisplayUrl: () => string;
}

/** Credentials to reach the repository are missing or were rejected. */
export class SourceAuthError extends Error {
	public constructor(message = "GitHub account not connected") {
		super(message);
		this.name = "SourceAuthError";
	}
}
