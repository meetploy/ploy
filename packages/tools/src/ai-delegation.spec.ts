import { randomUUID } from "node:crypto";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { db, pool, sql, tables } from "@meetploy/db";
import { verifyAIToken } from "@meetploy/shared";

import { consumeAIDelegation, handleAIDelegation } from "./ai-delegation.js";

import type { AITokenPayload } from "@meetploy/shared";

// Every waiting request holds a connection of its own.
vi.hoisted(() => {
	process.env.DB_POOL_MAX = "20";
});

/** The tests write rows and add a trigger, so they refuse any other database. */
function assertLocalDatabase(): void {
	const { hostname } = new URL(
		process.env.DATABASE_URL ?? "postgres://localhost:5433/ploy",
	);
	if (!["localhost", "127.0.0.1", "[::1]"].includes(hostname)) {
		throw new Error("AI delegation tests require a local PostgreSQL database");
	}
}
assertLocalDatabase();

const suffix = randomUUID();
const organizationId = `ai-grants-${suffix}`;
const projectId = `project-${suffix}`;
const otherProjectId = `other-project-${suffix}`;
const deploymentId = `deployment-${suffix}`;
const nextDeploymentId = `next-deployment-${suffix}`;
const otherProjectDeploymentId = `other-project-deployment-${suffix}`;

function credential(
	deployment: string | undefined = deploymentId,
	project = projectId,
): AITokenPayload {
	return {
		typ: "ai",
		projectId: project,
		deploymentId: deployment,
		exp: Date.now() + 3_600_000,
	};
}

async function call(path: string, parent: AITokenPayload, body: unknown) {
	return await handleAIDelegation(
		new Request(`https://ploy.test/ai${path}`, {
			method: "POST",
			headers: { authorization: "Bearer project-token" },
			body: JSON.stringify(body),
		}),
		parent,
		path,
	);
}

async function issue({
	maxRequests = 100,
	ttlSeconds = 600,
	parent = credential(),
} = {}): Promise<{ grantId: string; payload: AITokenPayload }> {
	const response = await call("/delegate", parent, {
		tenantId: "tenant",
		taskId: "task",
		models: ["allowed/model"],
		ttlSeconds,
		maxRequests,
	});
	expect(response.status).toBe(200);
	const { grantId, token } = (await response.json()) as {
		grantId: string;
		token: string;
	};
	const payload = await verifyAIToken(token);
	expect(payload?.delegation?.grantId).toBe(grantId);
	return { grantId, payload: payload! };
}

async function revoke(grantId: string, parent = credential()) {
	const response = await call("/delegate/revoke", parent, { grantId });
	return { status: response.status, body: (await response.json()) as unknown };
}

function settledAt(requestCount: number) {
	return { status: 200, body: { revoked: true, requestCount } };
}

async function admitted(payload: AITokenPayload): Promise<boolean> {
	return (await consumeAIDelegation(payload)) === undefined;
}

function total(results: boolean[]): number {
	return results.filter(Boolean).length;
}

async function stored(grantId: string) {
	const grant = await db.query.aiDelegation.findFirst({
		where: { id: grantId },
	});
	return grant!;
}

async function expire(grantId: string): Promise<void> {
	await db
		.update(tables.aiDelegation)
		.set({ expiresAt: sql`now() - interval '1 second'` })
		.where(sql`${tables.aiDelegation.id} = ${grantId}`);
}

async function isExpired(grantId: string): Promise<boolean> {
	const { rows } = await pool.query<{ expired: boolean }>(
		"SELECT expires_at <= clock_timestamp() AS expired FROM ai_delegation WHERE id = $1",
		[grantId],
	);
	return rows[0].expired;
}

async function waitUntilExpired(grantId: string): Promise<void> {
	await vi.waitFor(async () => expect(await isExpired(grantId)).toBe(true), {
		timeout: 10_000,
		interval: 50,
	});
}

/** Runs `test` while another connection holds the lock on the grant's row. */
async function whileRowIsHeld(
	grantId: string,
	test: (waiting: (count: number) => Promise<void>) => Promise<void>,
): Promise<void> {
	const holder = await pool.connect();
	try {
		await holder.query("BEGIN");
		await holder.query("SELECT 1 FROM ai_delegation WHERE id = $1 FOR UPDATE", [
			grantId,
		]);
		await test(async (count) => {
			await vi.waitFor(
				async () => {
					const { rows } = await holder.query<{ waiting: number }>(
						`SELECT count(DISTINCT pid)::int AS waiting FROM pg_locks
						WHERE NOT granted AND (
							(locktype = 'transactionid' AND transactionid = pg_current_xact_id()::xid)
							OR (locktype = 'tuple' AND relation = 'ai_delegation'::regclass)
						)`,
					);
					expect(rows[0].waiting).toBe(count);
				},
				{ timeout: 5_000, interval: 10 },
			);
		});
	} finally {
		await holder.query("COMMIT");
		holder.release();
	}
}

const PAUSE_LOCK = 7_261_940;

/**
 * Runs `test` while every admission stops after its statement began, so its
 * `now()` and snapshot are taken, and before it reaches the row.
 */
async function whileAdmissionsArePaused(
	test: (paused: (count: number) => Promise<void>) => Promise<void>,
): Promise<void> {
	const holder = await pool.connect();
	try {
		await holder.query(
			`CREATE OR REPLACE FUNCTION ai_delegation_pause() RETURNS trigger LANGUAGE plpgsql AS
			$$ BEGIN PERFORM pg_advisory_xact_lock_shared(${String(PAUSE_LOCK)}); RETURN NULL; END $$`,
		);
		await holder.query(
			`CREATE OR REPLACE TRIGGER ai_delegation_pause BEFORE UPDATE OF request_count ON ai_delegation
			FOR EACH STATEMENT EXECUTE FUNCTION ai_delegation_pause()`,
		);
		await holder.query("SELECT pg_advisory_lock($1)", [PAUSE_LOCK]);
		await test(async (count) => {
			await vi.waitFor(
				async () => {
					const { rows } = await holder.query<{ paused: number }>(
						"SELECT count(*)::int AS paused FROM pg_locks WHERE NOT granted AND locktype = 'advisory' AND objid = $1::oid",
						[PAUSE_LOCK],
					);
					expect(rows[0].paused).toBe(count);
				},
				{ timeout: 5_000, interval: 10 },
			);
		});
	} finally {
		await holder.query("SELECT pg_advisory_unlock_all()");
		await holder.query(
			"DROP TRIGGER IF EXISTS ai_delegation_pause ON ai_delegation",
		);
		await holder.query("DROP FUNCTION IF EXISTS ai_delegation_pause()");
		holder.release();
	}
}

beforeAll(async () => {
	await db
		.insert(tables.organization)
		.values({ id: organizationId, name: "AI grants" });
	await db.insert(tables.project).values(
		[projectId, otherProjectId].map((id) => ({
			id,
			name: "AI grants",
			organizationId,
			deploymentUrl: `${id}.example.test`,
		})),
	);
	await db.insert(tables.deployment).values(
		[
			{ id: deploymentId, projectId },
			{ id: nextDeploymentId, projectId },
			{ id: otherProjectDeploymentId, projectId: otherProjectId },
		].map((deployment) => ({
			...deployment,
			commitSha: "0".repeat(40),
			url: `${deployment.id}.example.test`,
		})),
	);
});

afterAll(async () => {
	await db
		.delete(tables.organization)
		.where(sql`${tables.organization.id} = ${organizationId}`);
	await pool.end();
});

describe("settling an AI delegation", () => {
	it.each([0, 1, 3])(
		"returns the final count after %i of 3 requests, also on a repeat",
		async (requests) => {
			const { grantId, payload } = await issue({ maxRequests: 3 });
			for (let i = 0; i < requests; i++) {
				expect(await admitted(payload)).toBe(true);
			}
			if (requests === 3) {
				expect((await consumeAIDelegation(payload))?.status).toBe(429);
			}

			expect(await revoke(grantId)).toEqual(settledAt(requests));
			const first = await stored(grantId);
			expect(first.revokedAt).toBeInstanceOf(Date);

			expect(await admitted(payload)).toBe(false);
			expect(await revoke(grantId)).toEqual(settledAt(requests));
			expect(await stored(grantId)).toEqual(first);
		},
	);

	it("settles an expired grant that was never revoked", async () => {
		const { grantId, payload } = await issue();
		expect(await admitted(payload)).toBe(true);
		await expire(grantId);
		expect(await revoke(grantId)).toEqual(settledAt(1));
		expect((await stored(grantId)).revokedAt).toBeInstanceOf(Date);
	});

	it("lets another deployment of the project settle only an expired grant", async () => {
		const { grantId, payload } = await issue();
		expect(await admitted(payload)).toBe(true);

		expect((await revoke(grantId, credential(nextDeploymentId))).status).toBe(
			404,
		);
		expect((await stored(grantId)).revokedAt).toBeNull();
		expect(await admitted(payload)).toBe(true);

		await expire(grantId);
		expect(await revoke(grantId, credential(nextDeploymentId))).toEqual(
			settledAt(2),
		);
		const first = await stored(grantId);
		expect(first.revokedAt).toBeInstanceOf(Date);
		expect(await revoke(grantId)).toEqual(settledAt(2));
		expect(await stored(grantId)).toEqual(first);
	});

	it("keeps a grant without a deployment from deployments while it is live", async () => {
		const parent = { ...credential(), deploymentId: undefined };
		const { grantId, payload } = await issue({ parent });
		expect((await revoke(grantId)).status).toBe(404);
		expect(await admitted(payload)).toBe(true);
		await expire(grantId);
		expect(await revoke(grantId)).toEqual(settledAt(1));
	});

	it("never settles a grant for another project, live or expired", async () => {
		const { grantId, payload } = await issue();
		expect(await admitted(payload)).toBe(true);
		const foreign = [
			credential(otherProjectDeploymentId, otherProjectId),
			credential(deploymentId, otherProjectId),
			{ ...credential(), projectId: otherProjectId, deploymentId: undefined },
		];
		for (const parent of foreign) {
			expect((await revoke(grantId, parent)).status).toBe(404);
		}
		expect(await admitted(payload)).toBe(true);
		await expire(grantId);
		for (const parent of foreign) {
			expect((await revoke(grantId, parent)).status).toBe(404);
		}
		expect((await stored(grantId)).revokedAt).toBeNull();
	});
});

describe("settling while requests arrive", () => {
	it("counts a request that reaches the row before the revoke", async () => {
		const { grantId, payload } = await issue();
		const requests: Promise<boolean>[] = [];
		let settled: ReturnType<typeof revoke> | undefined;
		await whileRowIsHeld(grantId, async (waiting) => {
			requests.push(admitted(payload));
			await waiting(1);
			settled = revoke(grantId);
			await waiting(2);
			requests.push(...Array.from({ length: 8 }, () => admitted(payload)));
			await waiting(10);
		});

		const results = await Promise.all(requests);
		expect(results[0]).toBe(true);
		expect(await settled).toEqual(settledAt(total(results)));
		expect(await admitted(payload)).toBe(false);
		expect((await stored(grantId)).requestCount).toBe(total(results));
	});

	it("admits no request that reaches the row after the revoke", async () => {
		const { grantId, payload } = await issue();
		expect(await admitted(payload)).toBe(true);
		const requests: Promise<boolean>[] = [];
		let settled: ReturnType<typeof revoke> | undefined;
		await whileRowIsHeld(grantId, async (waiting) => {
			settled = revoke(grantId);
			await waiting(1);
			requests.push(...Array.from({ length: 8 }, () => admitted(payload)));
			await waiting(9);
		});

		expect(await settled).toEqual(settledAt(1));
		expect(total(await Promise.all(requests))).toBe(0);
		expect((await stored(grantId)).requestCount).toBe(1);
	});

	it("returns exactly the number admitted when many requests race it", async () => {
		let refused = 0;
		for (let round = 0; round < 10; round++) {
			const { grantId, payload } = await issue();
			const requests = Array.from({ length: 40 }, () => admitted(payload));
			const done = 1 + round * 2;
			await Promise.all(requests.slice(0, done));
			const settled = revoke(grantId);
			requests.push(...Array.from({ length: 10 }, () => admitted(payload)));

			const count = total(await Promise.all(requests));
			expect(count).toBeGreaterThanOrEqual(done);
			expect(await settled).toEqual(settledAt(count));
			expect(await revoke(grantId)).toEqual(settledAt(count));
			expect((await stored(grantId)).requestCount).toBe(count);
			refused += requests.length - count;
		}
		expect(refused).toBeGreaterThan(0);
	});

	it("counts a request that began before the expiry and is admitted after it", async () => {
		const { grantId, payload } = await issue({ ttlSeconds: 2 });
		let request: Promise<boolean> | undefined;
		let settled: ReturnType<typeof revoke> | undefined;
		await whileRowIsHeld(grantId, async (waiting) => {
			request = admitted(payload);
			await waiting(1);
			expect(await isExpired(grantId)).toBe(false);
			await waitUntilExpired(grantId);
			settled = revoke(grantId, credential(nextDeploymentId));
			await waiting(2);
		});

		expect(await request).toBe(true);
		expect(await settled).toEqual(settledAt(1));
	});

	it.each([
		["its own", deploymentId],
		["another", nextDeploymentId],
	])(
		"refuses a request that began before the expiry once %s deployment settled the grant",
		async (_name, deployment) => {
			const { grantId, payload } = await issue({ ttlSeconds: 2 });
			let request: Promise<boolean> | undefined;
			let settled: Awaited<ReturnType<typeof revoke>> | undefined;
			await whileAdmissionsArePaused(async (paused) => {
				request = admitted(payload);
				await paused(1);
				expect(await isExpired(grantId)).toBe(false);
				await waitUntilExpired(grantId);
				settled = await revoke(grantId, credential(deployment));
			});

			expect(settled).toEqual(settledAt(0));
			expect(await request).toBe(false);
			expect((await stored(grantId)).requestCount).toBe(0);
		},
	);
});
