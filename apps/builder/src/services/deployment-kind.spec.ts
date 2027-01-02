import { randomUUID } from "node:crypto";

import {
	afterAll,
	beforeAll,
	beforeEach,
	describe,
	expect,
	test,
	vi,
} from "vitest";

import { db, DeploymentStatus, eq, ProjectKind, tables } from "@meetploy/db";

import { recordDeploymentKinds } from "./deployment-kind.js";

import type { ListObjectsV2Command } from "@aws-sdk/client-s3";

type Stored = string[] | Error | "hang";

const storage = vi.hoisted(() => ({
	entries: new Map<string, Stored>(),
	pageSize: 1000,
	continues: true,
}));

vi.mock("./upload.js", () => ({
	getS3Client: () => ({
		send: async (
			{ input }: ListObjectsV2Command,
			options?: { abortSignal?: AbortSignal },
		) => {
			const prefix = input.Prefix ?? "";
			const stored = storage.entries.get(prefix) ?? [];
			if (stored instanceof Error) {
				throw stored;
			}
			if (stored === "hang") {
				return await new Promise((_resolve, reject) => {
					options?.abortSignal?.addEventListener("abort", () =>
						reject(new Error("aborted")),
					);
				});
			}
			const start = Number(input.ContinuationToken ?? 0);
			const end = start + storage.pageSize;
			const entries = stored.slice(start, end);
			const truncated = end < stored.length;
			return {
				IsTruncated: truncated,
				NextContinuationToken:
					truncated && storage.continues ? String(end) : undefined,
				Contents: entries
					.filter((entry) => !entry.endsWith("/"))
					.map((entry) => ({ Key: prefix + entry })),
				CommonPrefixes: entries
					.filter((entry) => entry.endsWith("/"))
					.map((entry) => ({ Prefix: prefix + entry })),
			};
		},
	}),
}));

const WORKER = [
	"assets/",
	"ploy-assets.json",
	"ploy-manifest.json",
	"worker.js",
];
const NESTED_WORKER = ["ploy-manifest.json", "server/"];
const STATIC = ["assets/", "ploy-assets.json", "ploy-manifest.json"];

describe("recordDeploymentKinds", () => {
	const organizationId = `kinds-org-${randomUUID()}`;
	let projectId: string;

	beforeAll(async () => {
		vi.stubEnv("S3_BUCKET", "test");
		await db
			.insert(tables.organization)
			.values({ id: organizationId, name: "Kinds" });
	});

	beforeEach(async () => {
		storage.entries.clear();
		storage.pageSize = 1000;
		storage.continues = true;
		projectId = randomUUID();
		await db.insert(tables.project).values({
			id: projectId,
			name: "Kinds",
			organizationId,
			deploymentUrl: projectId,
			kind: ProjectKind.DYNAMIC,
		});
	});

	afterAll(async () => {
		vi.unstubAllEnvs();
		await db
			.delete(tables.organization)
			.where(eq(tables.organization.id, organizationId));
	});

	async function deploy(
		entries: Stored,
		values: Partial<typeof tables.deployment.$inferInsert> = {},
	): Promise<string> {
		const id = randomUUID();
		await db.insert(tables.deployment).values({
			id,
			projectId,
			commitSha: "0".repeat(40),
			status: DeploymentStatus.SUCCESS,
			url: id,
			...values,
		});
		storage.entries.set(`sites/${projectId}/${id}/`, entries);
		return id;
	}

	async function kindOf(id: string) {
		const deployment = await db.query.deployment.findFirst({ where: { id } });
		return deployment?.kind;
	}

	test("keeps workers dynamic after a static preview turned the project static", async () => {
		const worker = await deploy(WORKER);
		const nested = await deploy(NESTED_WORKER);
		const preview = await deploy(STATIC, { branch: "preview" });
		// What the builder did before it recorded the kind of a deployment.
		await db
			.update(tables.project)
			.set({ kind: ProjectKind.STATIC })
			.where(eq(tables.project.id, projectId));

		await recordDeploymentKinds(projectId);

		expect(await kindOf(worker)).toBe(ProjectKind.DYNAMIC);
		expect(await kindOf(nested)).toBe(ProjectKind.DYNAMIC);
		expect(await kindOf(preview)).toBe(ProjectKind.STATIC);
	});

	test("reads every page of a listing before it calls a deployment static", async () => {
		storage.pageSize = 1;
		const worker = await deploy(WORKER);
		const site = await deploy(STATIC);

		await recordDeploymentKinds(projectId);

		expect(await kindOf(worker)).toBe(ProjectKind.DYNAMIC);
		expect(await kindOf(site)).toBe(ProjectKind.STATIC);
	});

	test("does not guess from a cut-off listing that cannot be continued", async () => {
		storage.pageSize = 1;
		storage.continues = false;
		const worker = await deploy(WORKER);

		await recordDeploymentKinds(projectId);

		expect(await kindOf(worker)).toBeNull();
	});

	test("gives up on storage that does not answer", async () => {
		const stuck = await deploy("hang");
		const worker = await deploy(WORKER);

		await recordDeploymentKinds(projectId, 1000);

		expect(await kindOf(stuck)).toBeNull();
		expect(await kindOf(worker)).toBe(ProjectKind.DYNAMIC);
	});

	test("leaves a deployment alone when nothing proves its kind", async () => {
		const missing = await deploy([]);
		const unreadable = await deploy(new Error("storage offline"));
		const building = await deploy(WORKER, {
			status: DeploymentStatus.BUILDING,
		});
		const recorded = await deploy(WORKER, { kind: ProjectKind.STATIC });

		await recordDeploymentKinds(projectId);

		expect(await kindOf(missing)).toBeNull();
		expect(await kindOf(unreadable)).toBeNull();
		expect(await kindOf(building)).toBeNull();
		expect(await kindOf(recorded)).toBe(ProjectKind.STATIC);
	});
});
