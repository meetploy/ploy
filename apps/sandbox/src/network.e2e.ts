import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, test } from "vitest";

import { db, ProjectKind, tables } from "@meetploy/db";
import { dockerAvailable, ensureImage } from "@meetploy/sandbox-core";

import { destroy, exec, launch } from "./manager.js";

import type { SandboxScope } from "@meetploy/shared";

// Network isolation requires a Docker daemon.
const dockerReady = await dockerAvailable();

// busybox ships wget and honors $http_proxy, so it can prove the allow/deny
// policy without installing anything.
const TEST_IMAGE = process.env.SANDBOX_NET_TEST_IMAGE ?? "busybox:latest";

const suffix = String(process.hrtime.bigint());
const organizationId = `sbx-net-org-${suffix}`;
const projectId = `sbx-net-proj-${suffix}`;

const scope: SandboxScope = {
	organizationId,
	projectId,
	bindingName: "Sandbox",
	externalId: "net",
};

describe.runIf(dockerReady)("sandbox network isolation", () => {
	beforeAll(async () => {
		// Isolation is on by default; ensure the test image is present up front.
		await ensureImage(TEST_IMAGE);
		await db
			.insert(tables.organization)
			.values({ id: organizationId, name: "Sandbox Net E2E Org" })
			.onConflictDoNothing();
		await db
			.insert(tables.project)
			.values({
				id: projectId,
				name: "sandbox-net-e2e",
				organizationId,
				kind: ProjectKind.DYNAMIC,
				deploymentUrl: `sandbox-net-e2e-${suffix}`,
			})
			.onConflictDoNothing();
		await launch(scope, { image: TEST_IMAGE });
	}, 180000);

	afterAll(async () => {
		try {
			await destroy(scope);
		} catch {
			// best-effort
		}
		await db
			.delete(tables.sandbox)
			.where(eq(tables.sandbox.projectId, projectId));
		await db.delete(tables.project).where(eq(tables.project.id, projectId));
		await db
			.delete(tables.organization)
			.where(eq(tables.organization.id, organizationId));
	});

	test("reaches the public internet", async () => {
		const result = await exec(
			scope,
			"wget -T 20 -q -O /dev/null http://example.com/ && echo REACHED",
			undefined,
			{ image: TEST_IMAGE },
		);
		expect(result).toMatchObject({
			exitCode: 0,
			stdout: expect.stringContaining("REACHED"),
			stderr: "",
		});
	}, 60000);

	test("cannot reach cloud metadata (link-local)", async () => {
		const result = await exec(
			scope,
			"wget -T 8 -q -O /dev/null http://169.254.169.254/",
			undefined,
			{ image: TEST_IMAGE },
		);
		expect(result.success).toBe(false);
	}, 30000);

	test("cannot reach a private RFC1918 address", async () => {
		const result = await exec(
			scope,
			"wget -T 8 -q -O /dev/null http://10.255.255.1/",
			undefined,
			{ image: TEST_IMAGE },
		);
		expect(result.success).toBe(false);
	}, 30000);
});
