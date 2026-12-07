import { execFile, spawn } from "node:child_process";
import { createHmac, timingSafeEqual } from "node:crypto";
import { mkdir, rm, stat } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { Readable } from "node:stream";
import { promisify } from "node:util";

import type {
	GitPermission,
	PloyGitBackend,
	PloyGitBranch,
	PloyGitCommit,
} from "./backend.js";
import type { ReadableStream as WebReadableStream } from "node:stream/web";

const execFileAsync = promisify(execFile);

const REPO_ID_PATTERN = /^[A-Za-z0-9_-]+\/[a-z0-9][a-z0-9._-]*$/;
const DEVELOPMENT_SECRET = "ploy-local-git-development-secret";

export function getLocalGitRoot(): string {
	const configured = process.env.PLOY_GIT_LOCAL_DIR ?? ".ploy-git";
	return isAbsolute(configured) ? configured : resolve(configured);
}

function getLocalGitBaseUrl(): string {
	const base =
		process.env.PLOY_GIT_LOCAL_URL ??
		`${process.env.API_URL ?? "http://localhost:4002"}/git`;
	return base.replace(/\/+$/, "");
}

function getLocalGitSecret(): string {
	const secret = process.env.PLOY_GIT_LOCAL_SECRET?.trim();
	if (secret) {
		return secret;
	}
	// The development secret is public, so in production it would let anyone
	// mint push and clone tokens for every local repository.
	if (process.env.NODE_ENV === "production") {
		throw new Error("PLOY_GIT_LOCAL_SECRET must be set in production");
	}
	return DEVELOPMENT_SECRET;
}

export function isValidLocalRepoId(id: string): boolean {
	return REPO_ID_PATTERN.test(id) && !id.includes("..");
}

export function localRepoPath(id: string): string {
	if (!isValidLocalRepoId(id)) {
		throw new Error(`Invalid repository id: ${id}`);
	}
	return join(getLocalGitRoot(), `${id}.git`);
}

interface LocalGitTokenPayload {
	repo: string;
	perms: GitPermission[];
	exp: number;
}

function sign(data: string): string {
	return createHmac("sha256", getLocalGitSecret())
		.update(data)
		.digest("base64url");
}

export function signLocalGitToken(
	repo: string,
	perms: GitPermission[],
	ttlSeconds: number,
): string {
	const payload: LocalGitTokenPayload = {
		repo,
		perms,
		exp: Math.floor(Date.now() / 1000) + ttlSeconds,
	};
	const encoded = Buffer.from(JSON.stringify(payload)).toString("base64url");
	return `${encoded}.${sign(encoded)}`;
}

export function verifyLocalGitToken(
	token: string,
	repo: string,
	permission: GitPermission,
): boolean {
	const [encoded, signature] = token.split(".");
	if (!encoded || !signature) {
		return false;
	}
	const expected = Buffer.from(sign(encoded));
	const actual = Buffer.from(signature);
	if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) {
		return false;
	}
	try {
		const payload = JSON.parse(
			Buffer.from(encoded, "base64url").toString("utf8"),
		) as LocalGitTokenPayload;
		return (
			payload.repo === repo &&
			payload.exp > Date.now() / 1000 &&
			payload.perms.includes(permission)
		);
	} catch {
		return false;
	}
}

async function git(repoPath: string, args: string[]): Promise<string> {
	const { stdout } = await execFileAsync(
		"git",
		["--git-dir", repoPath, ...args],
		{
			maxBuffer: 64 * 1024 * 1024,
		},
	);
	return stdout;
}

async function exists(path: string): Promise<boolean> {
	return await stat(path).then(
		() => true,
		() => false,
	);
}

const COMMIT_FORMAT = "--format=%H%x00%B%x1e";

function parseCommits(output: string): PloyGitCommit[] {
	return output
		.split("\x1e")
		.map((entry) => entry.trim())
		.filter(Boolean)
		.map((entry) => {
			const [sha, ...message] = entry.split("\x00");
			return { sha, message: message.join("\x00").trim() };
		});
}

export function createLocalGitBackend(): PloyGitBackend {
	const remoteUrl = (id: string, token: string) => {
		const url = new URL(`${getLocalGitBaseUrl()}/${id}.git`);
		url.username = "t";
		url.password = token;
		return url.toString();
	};

	return {
		kind: "local",
		async createRepo(id, { defaultBranch }) {
			const path = localRepoPath(id);
			if (await exists(path)) {
				throw new Error(`Repository ${id} already exists`);
			}
			await mkdir(dirname(path), { recursive: true });
			await execFileAsync("git", [
				"init",
				"--bare",
				`--initial-branch=${defaultBranch}`,
				path,
			]);
			await git(path, ["config", "http.receivepack", "true"]);
		},
		async deleteRepo(id) {
			await rm(localRepoPath(id), { recursive: true, force: true });
		},
		cloneUrl(id) {
			return `${getLocalGitBaseUrl()}/${id}.git`;
		},
		async getRemoteUrl(id, { permissions, ttlSeconds }) {
			return remoteUrl(id, signLocalGitToken(id, permissions, ttlSeconds));
		},
		async getImportRemoteUrl(id, ttlSeconds) {
			return remoteUrl(
				id,
				signLocalGitToken(id, ["read", "write"], ttlSeconds),
			);
		},
		async listCommits(id, { branch, limit }) {
			try {
				return parseCommits(
					await git(localRepoPath(id), [
						"log",
						COMMIT_FORMAT,
						"-n",
						String(limit),
						branch ? `refs/heads/${branch}` : "HEAD",
						"--",
					]),
				);
			} catch {
				return [];
			}
		},
		async getCommit(id, sha) {
			try {
				const [commit] = parseCommits(
					await git(localRepoPath(id), [
						"log",
						COMMIT_FORMAT,
						"-n",
						"1",
						`${sha}^{commit}`,
						"--",
					]),
				);
				return commit ?? null;
			} catch {
				return null;
			}
		},
		async listBranches(id): Promise<PloyGitBranch[]> {
			const output = await git(localRepoPath(id), [
				"for-each-ref",
				"--format=%(refname:short) %(objectname)",
				"refs/heads",
			]);
			return output
				.split("\n")
				.filter(Boolean)
				.map((line) => {
					const [name, headSha] = line.split(" ");
					return { name, headSha };
				});
		},
		async listFiles(id, ref) {
			const output = await git(localRepoPath(id), [
				"ls-tree",
				"-r",
				"--name-only",
				ref,
			]);
			return output.split("\n").filter(Boolean);
		},
		async readFile(id, path, ref) {
			try {
				return await git(localRepoPath(id), ["show", `${ref}:${path}`]);
			} catch {
				return null;
			}
		},
	};
}

export interface LocalRefUpdate {
	ref: string;
	before: string;
	after: string;
}

const ZERO_SHA = "0000000000000000000000000000000000000000";

async function snapshotRefs(repoPath: string): Promise<Map<string, string>> {
	const output = await git(repoPath, [
		"for-each-ref",
		"--format=%(refname) %(objectname)",
	]).catch(() => "");
	return new Map(
		output
			.split("\n")
			.filter(Boolean)
			.map((line) => {
				const [ref, sha] = line.split(" ");
				return [ref, sha] as const;
			}),
	);
}

function diffRefs(
	before: Map<string, string>,
	after: Map<string, string>,
): LocalRefUpdate[] {
	const updates: LocalRefUpdate[] = [];
	for (const [ref, sha] of after) {
		const previous = before.get(ref);
		if (previous !== sha) {
			updates.push({ ref, before: previous ?? ZERO_SHA, after: sha });
		}
	}
	for (const [ref, sha] of before) {
		if (!after.has(ref)) {
			updates.push({ ref, before: sha, after: ZERO_SHA });
		}
	}
	return updates;
}

function parseBasicAuth(header: string | null): string | null {
	if (!header?.toLowerCase().startsWith("basic ")) {
		return null;
	}
	const decoded = Buffer.from(header.slice(6), "base64").toString("utf8");
	const separator = decoded.indexOf(":");
	return separator === -1 ? null : decoded.slice(separator + 1);
}

function unauthorized(): Response {
	return new Response("Authentication required\n", {
		status: 401,
		headers: { "WWW-Authenticate": 'Basic realm="Ploy Git"' },
	});
}

/**
 * Serves a local Ploy Git repository over git smart HTTP via
 * `git http-backend`. `path` is the part after the mount point, e.g.
 * `/<org>/<repo>.git/info/refs`. `onPush` runs after a push changed refs.
 */
export async function handleLocalGitRequest(
	request: Request,
	path: string,
	onPush: (repoId: string, updates: LocalRefUpdate[]) => Promise<void>,
): Promise<Response> {
	const match = /^\/(.+?)\.git(\/.*)$/.exec(path);
	if (!match || !isValidLocalRepoId(match[1])) {
		return new Response("Not found\n", { status: 404 });
	}
	const [, repoId, gitPath] = match;
	const url = new URL(request.url);
	// http-backend runs receive-pack for a `/git-receive-pack` path whatever the
	// `service` parameter says, so either one marks the request as a push.
	const isPush =
		url.searchParams.get("service") === "git-receive-pack" ||
		gitPath.endsWith("/git-receive-pack");

	const token = parseBasicAuth(request.headers.get("authorization"));
	if (
		!token ||
		!verifyLocalGitToken(token, repoId, isPush ? "write" : "read")
	) {
		return unauthorized();
	}

	const repoPath = localRepoPath(repoId);
	if (!(await exists(repoPath))) {
		return new Response("Repository not found\n", { status: 404 });
	}

	const isReceive = request.method === "POST" && isPush;
	const before = isReceive ? await snapshotRefs(repoPath) : null;

	const child = spawn("git", ["http-backend"], {
		env: {
			PATH: process.env.PATH ?? "",
			GIT_PROJECT_ROOT: getLocalGitRoot(),
			GIT_HTTP_EXPORT_ALL: "1",
			PATH_INFO: `/${repoId}.git${gitPath}`,
			REQUEST_METHOD: request.method,
			QUERY_STRING: url.search.replace(/^\?/, ""),
			CONTENT_TYPE: request.headers.get("content-type") ?? "",
			HTTP_CONTENT_ENCODING: request.headers.get("content-encoding") ?? "",
			GIT_PROTOCOL: request.headers.get("git-protocol") ?? "",
			REMOTE_USER: "ploy",
			REMOTE_ADDR: "127.0.0.1",
		},
	});

	if (request.body) {
		Readable.fromWeb(request.body as unknown as WebReadableStream).pipe(
			child.stdin,
		);
	} else {
		child.stdin.end();
	}

	const chunks: Buffer[] = [];
	child.stdout.on("data", (chunk: Buffer) => chunks.push(chunk));
	await new Promise<void>((resolveExit, reject) => {
		child.on("error", reject);
		child.on("close", () => resolveExit());
	});

	const output = Buffer.concat(chunks);
	let headerEnd = output.indexOf("\r\n\r\n");
	let separatorLength = 4;
	if (headerEnd === -1) {
		headerEnd = output.indexOf("\n\n");
		separatorLength = 2;
	}
	if (headerEnd === -1) {
		return new Response("git http-backend failed\n", { status: 500 });
	}
	const headers = new Headers();
	let status = 200;
	for (const line of output
		.subarray(0, headerEnd)
		.toString("utf8")
		.split(/\r?\n/)) {
		const separator = line.indexOf(":");
		if (separator === -1) {
			continue;
		}
		const name = line.slice(0, separator).trim();
		const value = line.slice(separator + 1).trim();
		if (name.toLowerCase() === "status") {
			status = Number.parseInt(value, 10) || 200;
		} else {
			headers.append(name, value);
		}
	}

	if (before) {
		const updates = diffRefs(before, await snapshotRefs(repoPath));
		if (updates.length > 0) {
			await onPush(repoId, updates);
		}
	}

	return new Response(output.subarray(headerEnd + separatorLength), {
		status,
		headers,
	});
}
