import { randomUUID } from "node:crypto";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { db, OrganizationRole, pool, sql, tables } from "@meetploy/db";

import {
	consumeNativeConsent,
	createNativeConsent,
} from "../src/services/native-oauth-consent.js";
import {
	nativeTokenHash,
	pkceChallenge,
} from "../src/services/native-oauth-policy.js";
import {
	createRegisteredNativeClient,
	mutateRegisteredNativeClient,
} from "../src/services/native-oauth-registry.js";
import {
	exchangeNativeCode,
	issueNativeCode,
	nativeUserinfo,
	refreshNativeToken,
} from "../src/services/native-oauth.js";
import {
	isNativeOAuthTestDatabaseUrl,
	prepareNativeOAuthTestDatabase,
} from "../src/services/native-oauth.test-support.js";

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Kind = "approval" | "mutation";
const suffix = randomUUID();
const userId = `lock-owner-${suffix}`;
const organizationId = `lock-org-${suffix}`;
const previousClients = process.env.NATIVE_OAUTH_CLIENTS;
let validated = false;

function settled<T>(promise: Promise<T>): Promise<PromiseSettledResult<T>> {
	return Promise.allSettled([promise]).then(([result]) => result);
}
function errorCode(error: unknown): string | undefined {
	if (!error || typeof error !== "object") {
		return undefined;
	}
	if ("code" in error && typeof error.code === "string") {
		return error.code;
	}
	return "cause" in error ? errorCode(error.cause) : undefined;
}

async function prepare(): Promise<void> {
	if (!isNativeOAuthTestDatabaseUrl(process.env.DATABASE_URL)) {
		throw new Error(
			"Lock-order regression requires an explicit local PostgreSQL ploytest or ploytest_* database",
		);
	}
	validated = true;
	await prepareNativeOAuthTestDatabase();
	process.env.NATIVE_OAUTH_CLIENTS = "[]";
	await db.insert(tables.user).values({
		id: userId,
		email: `${userId}@example.test`,
		name: "Lock order fixture",
	});
	await db
		.insert(tables.organization)
		.values({ id: organizationId, name: "Lock order fixture" });
	await db
		.insert(tables.userOrganization)
		.values({ userId, organizationId, role: OrganizationRole.OWNER });
}
async function cleanup(): Promise<void> {
	try {
		if (validated) {
			await db
				.delete(tables.organization)
				.where(sql`${tables.organization.id} = ${organizationId}`);
			await db.delete(tables.user).where(sql`${tables.user.id} = ${userId}`);
		}
	} finally {
		if (previousClients === undefined) {
			delete process.env.NATIVE_OAUTH_CLIENTS;
		} else {
			process.env.NATIVE_OAUTH_CLIENTS = previousClients;
		}
	}
}

beforeAll(prepare);
afterAll(cleanup);

describe("native consent and registry PostgreSQL lock ordering", () => {
	it.each(["revoke", "update", "delete"] as const)(
		"approval cannot deadlock or roll back %s after the registry owns its client lock",
		async (operation) => {
			const client = await createRegisteredNativeClient(
				userId,
				organizationId,
				{
					name: `ordering-${operation}`,
					redirectUris: ["http://127.0.0.1/callback"],
					scopes: ["openid", "phantom"],
				},
			);
			const ticket = await createNativeConsent({
				userId,
				clientId: client.clientId,
				redirectUri: "http://127.0.0.1:49152/callback",
				codeChallenge: pkceChallenge("o".repeat(43))!,
				scope: "openid phantom",
				state: `state-${suffix}`,
			});
			expect(ticket).not.toBeNull();
			let nextKind: Kind = "approval";
			let approvalAtClientLock = false;
			let mutationOwnsClientLock = false;
			let allowApproval!: () => void;
			let allowMutation!: () => void;
			const approvalGate = new Promise<void>((resolve) => {
				allowApproval = resolve;
			});
			const mutationGate = new Promise<void>((resolve) => {
				allowMutation = resolve;
			});
			const pids: Record<Kind, number> = { approval: 0, mutation: 0 };
			const descriptor = Object.getOwnPropertyDescriptor(db, "transaction");
			const transaction = db.transaction.bind(db);
			Object.defineProperty(db, "transaction", {
				configurable: true,
				writable: true,
				value: async (
					run: (tx: Transaction) => Promise<unknown>,
					config?: Parameters<typeof db.transaction>[1],
				) => {
					const kind = nextKind;
					return await transaction(async (tx) => {
						pids[kind] = (
							await tx.execute<{ pid: number }>(
								sql`SELECT pg_backend_pid() AS pid`,
							)
						).rows[0].pid;
						let firstExecute = true;
						const wrapped = new Proxy(tx, {
							get: (target, key) => {
								if (key === "execute") {
									return async (
										query: Parameters<Transaction["execute"]>[0],
									) => {
										if (!firstExecute) {
											return await target.execute(query);
										}
										firstExecute = false;
										if (kind === "approval") {
											approvalAtClientLock = true;
											await approvalGate;
											return await target.execute(query);
										}
										const result = await target.execute(query);
										mutationOwnsClientLock = true;
										await mutationGate;
										return result;
									};
								}
								const value = Reflect.get(target, key, target);
								return typeof value === "function" ? value.bind(target) : value;
							},
						});
						return await run(wrapped);
					}, config);
				},
			});
			let approval: Promise<PromiseSettledResult<unknown>> | undefined;
			let mutation: Promise<PromiseSettledResult<unknown>> | undefined;
			try {
				approval = settled(consumeNativeConsent(userId, ticket!, true));
				await vi.waitFor(() => expect(approvalAtClientLock).toBe(true), {
					timeout: 5000,
					interval: 10,
				});
				nextKind = "mutation";
				mutation = settled(
					mutateRegisteredNativeClient(
						userId,
						organizationId,
						client.clientId,
						operation,
						client.clientId,
						operation === "update" ? { scopes: ["openid"] } : {},
						operation === "delete" ? "DELETE" : undefined,
					),
				);
				await vi.waitFor(() => expect(mutationOwnsClientLock).toBe(true), {
					timeout: 5000,
					interval: 10,
				});
				allowApproval();
				// Observe the actual PostgreSQL wait edge; no timing-only race or synthetic DB result.
				await vi.waitFor(
					async () => {
						const result = await pool.query<{ waiting: boolean }>(
							"SELECT $2::int = ANY(pg_blocking_pids($1::int)) AS waiting",
							[pids.approval, pids.mutation],
						);
						expect(result.rows[0].waiting).toBe(true);
					},
					{ timeout: 5000, interval: 10 },
				);
				allowMutation();
				const results = await Promise.all([approval, mutation]);
				expect(
					results
						.filter((result) => result.status === "rejected")
						.map((result) => errorCode(result.reason)),
				).toEqual([]);
				expect(results[0]).toEqual({ status: "fulfilled", value: null });
				expect(results[1].status).toBe("fulfilled");
				const stored = await db.query.nativeOauthClient.findFirst({
					where: { clientId: client.clientId },
				});
				expect(stored?.revision).toBe(client.revision + 1);
				expect(!!stored?.deletedAt).toBe(operation === "delete");
				expect(
					await db.query.nativeOauthConsent.findFirst({
						where: { tokenHash: nativeTokenHash(ticket!) },
					}),
				).toBeUndefined();
				expect(
					await db.query.nativeOauthCode.findFirst({
						where: { clientId: client.clientId },
					}),
				).toBeUndefined();
			} finally {
				allowApproval();
				allowMutation();
				await Promise.all(
					[approval, mutation].filter((value) => value !== undefined),
				);
				if (descriptor) {
					Object.defineProperty(db, "transaction", descriptor);
				} else {
					Reflect.deleteProperty(db, "transaction");
				}
			}
		},
	);
});

it("refresh does not request the client row lock after locking its grant during policy update", async () => {
	const client = await createRegisteredNativeClient(userId, organizationId, {
		name: "ordering-refresh",
		redirectUris: ["http://127.0.0.1/callback"],
		scopes: ["openid", "phantom"],
	});
	const verifier = "r".repeat(43);
	const redirectUri = "http://127.0.0.1:49152/callback";
	const code = await issueNativeCode({
		userId,
		clientId: client.clientId,
		redirectUri,
		codeChallenge: pkceChallenge(verifier)!,
		scope: "openid phantom",
	});
	const first = await exchangeNativeCode({
		clientId: client.clientId,
		code,
		redirectUri,
		codeVerifier: verifier,
	});
	expect(first).not.toBeNull();
	let release!: () => void;
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	let mutationOwnsClient = false;
	let intercepted = false;
	const descriptor = Object.getOwnPropertyDescriptor(db, "transaction");
	const transaction = db.transaction.bind(db);
	Object.defineProperty(db, "transaction", {
		configurable: true,
		writable: true,
		value: async (
			run: (tx: Transaction) => Promise<unknown>,
			config?: Parameters<typeof db.transaction>[1],
		) => {
			if (intercepted) {
				return await transaction(run, config);
			}
			intercepted = true;
			return await transaction(async (tx) => {
				let firstExecute = true;
				return await run(
					new Proxy(tx, {
						get: (target, key) => {
							if (key === "execute") {
								return async (query: Parameters<Transaction["execute"]>[0]) => {
									const result = await target.execute(query);
									if (firstExecute) {
										firstExecute = false;
										mutationOwnsClient = true;
										await gate;
									}
									return result;
								};
							}
							const value = Reflect.get(target, key, target);
							return typeof value === "function" ? value.bind(target) : value;
						},
					}),
				);
			}, config);
		},
	});
	let mutation: Promise<PromiseSettledResult<unknown>> | undefined;
	let refresh:
		| ReturnType<typeof settled<Awaited<ReturnType<typeof refreshNativeToken>>>>
		| undefined;
	try {
		mutation = settled(
			mutateRegisteredNativeClient(
				userId,
				organizationId,
				client.clientId,
				"update",
				client.clientId,
				{ scopes: ["openid"] },
			),
		);
		await vi.waitFor(() => expect(mutationOwnsClient).toBe(true), {
			timeout: 5000,
			interval: 10,
		});
		let finished = false;
		refresh = settled(
			refreshNativeToken(client.clientId, first!.refresh_token),
		);
		void refresh.then(() => {
			finished = true;
		});
		await vi.waitFor(() => expect(finished).toBe(true), {
			timeout: 5000,
			interval: 10,
		});
		const result = await refresh;
		expect(result.status).toBe("fulfilled");
		if (result.status !== "fulfilled" || !result.value) {
			throw new Error("Refresh failed while registration was locked");
		}
		release();
		expect((await mutation).status).toBe("fulfilled");
		expect(await nativeUserinfo(result.value.access_token)).toBeNull();
		expect(
			await refreshNativeToken(client.clientId, result.value.refresh_token),
		).toBeNull();
	} finally {
		release();
		await Promise.all(
			[mutation, refresh].filter((value) => value !== undefined),
		);
		if (descriptor) {
			Object.defineProperty(db, "transaction", descriptor);
		} else {
			Reflect.deleteProperty(db, "transaction");
		}
	}
});
