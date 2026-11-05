import { AsyncLocalStorage } from "node:async_hooks";

import { drizzle } from "drizzle-orm/node-postgres";

import { db, pool, relations, sql, tables, SandboxStatus } from "@meetploy/db";
import {
	PrivateProfileError,
	validateProfileBinding,
	type PrivateConnectionScope,
	type PrivateProfileStore,
	type StoredExecutionLease,
	type StoredPrivateProfile,
} from "@meetploy/sandbox-core";

type Database = Omit<typeof db, "$client">;
const context = new AsyncLocalStorage<Database>();
const database = () => context.getStore() ?? db;
function fromLease(binding: Record<string, unknown>): StoredExecutionLease {
	return structuredClone(binding) as unknown as StoredExecutionLease;
}
function matches(lease: StoredExecutionLease, scope: PrivateConnectionScope) {
	return (
		lease.projectId === scope.projectId &&
		lease.organizationId === scope.organizationId &&
		lease.ownerId === scope.ownerId &&
		lease.connectionId === scope.connectionId
	);
}
export const privateProfileStore: PrivateProfileStore = {
	async withConnectionLock(scope, run) {
		if (context.getStore()) {
			throw new PrivateProfileError("LEASE_INVALID");
		}
		const client = await pool.connect();
		const key = JSON.stringify([
			"private-profile",
			scope.projectId,
			scope.ownerId,
			scope.connectionId,
		]);
		let locked = false;
		let discard = true;
		try {
			const result = await client.query<{ locked: boolean }>(
				"select pg_try_advisory_lock(hashtextextended($1,0)) as locked",
				[key],
			);
			locked = result.rows[0]?.locked;
			discard = false;
			if (!locked) {
				throw new PrivateProfileError("CONNECTION_BUSY");
			}
			return await context.run(drizzle({ client, relations }), run);
		} finally {
			if (locked) {
				try {
					const result = await client.query<{ unlocked: boolean }>(
						"select pg_advisory_unlock(hashtextextended($1,0)) as unlocked",
						[key],
					);
					discard = !result.rows[0]?.unlocked;
				} catch {
					discard = true;
				}
			}
			client.release(discard);
		}
	},
	async connection(scope) {
		const row = await database().query.privateProfileConnection.findFirst({
			where: {
				projectId: scope.projectId,
				organizationId: scope.organizationId,
				ownerId: scope.ownerId,
				connectionId: scope.connectionId,
			},
		});
		return row
			? {
					version: row.version,
					revokedThroughVersion: row.revokedThroughVersion,
					nextProfileGeneration: row.nextProfileGeneration,
				}
			: null;
	},
	async saveConnection(scope, state) {
		await database()
			.insert(tables.privateProfileConnection)
			.values({ ...scope, ...state })
			.onConflictDoUpdate({
				target: [
					tables.privateProfileConnection.projectId,
					tables.privateProfileConnection.ownerId,
					tables.privateProfileConnection.connectionId,
				],
				set: { ...state, updatedAt: new Date() },
			});
	},
	async profile(projectId, profileId) {
		const row = await database().query.privateProtectedProfile.findFirst({
			where: { id: profileId, projectId },
		});
		if (!row) {
			return null;
		}
		const binding = row.binding as unknown as StoredPrivateProfile;
		validateProfileBinding(binding);
		if (
			binding.profileId !== row.id ||
			binding.projectId !== row.projectId ||
			binding.organizationId !== row.organizationId ||
			binding.ownerId !== row.ownerId ||
			binding.connectionId !== row.connectionId ||
			binding.version !== row.version ||
			binding.generation !== row.generation ||
			binding.expiresAt !== row.expiresAt.getTime()
		) {
			throw new PrivateProfileError("PROFILE_INVALID");
		}
		return {
			...binding,
			ciphertext: row.ciphertext,
			files: row.files,
			createdAt: row.createdAt.getTime(),
			revokedAt: row.revokedAt?.getTime() ?? null,
		};
	},
	async saveProfile(profile) {
		const { ciphertext, files, createdAt, revokedAt, ...binding } = profile;
		await database()
			.insert(tables.privateProtectedProfile)
			.values({
				id: profile.profileId,
				projectId: profile.projectId,
				organizationId: profile.organizationId,
				ownerId: profile.ownerId,
				connectionId: profile.connectionId,
				version: profile.version,
				generation: profile.generation,
				binding: { ...binding },
				ciphertext,
				files,
				expiresAt: new Date(profile.expiresAt),
				createdAt: new Date(createdAt),
				revokedAt: revokedAt === null ? null : new Date(revokedAt),
			});
	},
	async lease(projectId, leaseId) {
		const row = await database().query.sandboxExecutionLease.findFirst({
			where: { id: leaseId, projectId },
		});
		return row ? fromLease(row.binding) : null;
	},
	async activeLease(scope) {
		const rows = await database().query.sandbox.findMany({
			where: {
				projectId: scope.projectId,
				organizationId: scope.organizationId,
			},
			columns: { protectedLease: true },
		});
		return (
			rows
				.flatMap((row) =>
					row.protectedLease ? [fromLease(row.protectedLease)] : [],
				)
				.find((lease) => matches(lease, scope) && !lease.stopReceipt) ?? null
		);
	},
	async reserveLease(lease) {
		await database().transaction(async (tx) => {
			const sandbox = await tx
				.insert(tables.sandbox)
				.values({
					projectId: lease.projectId,
					organizationId: lease.organizationId,
					externalId: lease.sandboxId,
					image: "pending",
					volumeName: "pending",
					status: SandboxStatus.PROVISIONING,
					protectedLease: { ...lease },
				})
				.onConflictDoNothing()
				.returning({ id: tables.sandbox.id });
			if (sandbox.length !== 1) {
				throw new PrivateProfileError("LEASE_INVALID");
			}
			await tx.insert(tables.sandboxExecutionLease).values({
				id: lease.leaseId,
				projectId: lease.projectId,
				organizationId: lease.organizationId,
				ownerId: lease.ownerId,
				connectionId: lease.connectionId,
				version: lease.version,
				sandboxExternalId: lease.sandboxId,
				active: true,
				binding: { ...lease },
				expiresAt: new Date(lease.expiresAt),
			});
		});
	},
	async saveLease(lease) {
		await database().transaction(async (tx) => {
			await tx
				.insert(tables.sandboxExecutionLease)
				.values({
					id: lease.leaseId,
					projectId: lease.projectId,
					organizationId: lease.organizationId,
					ownerId: lease.ownerId,
					connectionId: lease.connectionId,
					version: lease.version,
					sandboxExternalId: lease.sandboxId,
					active: !lease.stopReceipt,
					binding: { ...lease },
					expiresAt: new Date(lease.expiresAt),
				})
				.onConflictDoUpdate({
					target: tables.sandboxExecutionLease.id,
					set: { binding: { ...lease }, active: !lease.stopReceipt },
				});
			await tx
				.update(tables.sandbox)
				.set({ protectedLease: { ...lease } })
				.where(
					sql`${tables.sandbox.projectId}=${lease.projectId} and ${tables.sandbox.externalId}=${lease.sandboxId} and ${tables.sandbox.protectedLease}->>'leaseId'=${lease.leaseId}`,
				);
		});
	},
	async sandboxLeases(scope, throughVersion) {
		const rows = await database().query.sandbox.findMany({
			where: {
				projectId: scope.projectId,
				organizationId: scope.organizationId,
			},
			columns: { protectedLease: true },
		});
		return rows
			.flatMap((row) =>
				row.protectedLease ? [fromLease(row.protectedLease)] : [],
			)
			.filter(
				(lease) => matches(lease, scope) && lease.version <= throughVersion,
			);
	},
	async fenceConnection(scope, throughVersion, now) {
		await database()
			.update(tables.privateProtectedProfile)
			.set({ revokedAt: new Date(now) })
			.where(
				sql`${tables.privateProtectedProfile.projectId}=${scope.projectId} and ${tables.privateProtectedProfile.ownerId}=${scope.ownerId} and ${tables.privateProtectedProfile.connectionId}=${scope.connectionId} and ${tables.privateProtectedProfile.version}<=${throughVersion}`,
			);
		const refs = await privateProfileStore.sandboxLeases(scope, throughVersion);
		for (const lease of refs) {
			lease.revokedAt = now;
			await privateProfileStore.saveLease(lease);
		}
	},
};
