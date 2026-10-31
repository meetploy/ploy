import { HTTPException } from "hono/http-exception";

import { assertOrganizationManager } from "@/middleware/organization-role.js";

import { db, OrganizationStatus, sql, tables } from "@meetploy/db";

import {
	parseNativeClients,
	nativeClientRegistrationSchema,
} from "./native-oauth-policy.js";

import type { NativeClient } from "./native-oauth-policy.js";

export type NativeClientPolicy = NativeClient & {
	organizationId?: string;
	organizationName?: string;
	name?: string;
	revision?: number;
	allowPublicLogin?: boolean;
};
export type NativePolicyReader = Pick<typeof db, "query">;

export async function resolveNativeClient(
	clientId: string,
	reader: NativePolicyReader = db,
): Promise<NativeClientPolicy | undefined> {
	const configured = parseNativeClients().find(
		(client) => client.clientId === clientId,
	);
	if (configured) {
		return configured;
	}
	const registered = await reader.query.nativeOauthClient.findFirst({
		where: { clientId, deletedAt: { isNull: true } },
	});
	if (!registered) {
		return undefined;
	}
	const organization = await reader.query.organization.findFirst({
		where: { id: registered.organizationId, status: OrganizationStatus.ACTIVE },
	});
	if (!organization) {
		return undefined;
	}
	return {
		clientId,
		redirectUris: registered.redirectUris,
		scopes: registered.scopes,
		organizationId: registered.organizationId,
		organizationName: organization.name,
		name: registered.name,
		revision: registered.revision,
		allowPublicLogin: registered.allowPublicLogin,
	};
}

export async function nativeClientUserAllowed(
	client: NativeClientPolicy,
	userId: string,
	reader: NativePolicyReader = db,
): Promise<boolean> {
	if (!client.organizationId || client.allowPublicLogin) {
		return true;
	}
	return !!(await reader.query.userOrganization.findFirst({
		where: { userId, organizationId: client.organizationId },
	}));
}

export interface NativeRegistryCreate {
	name: string;
	redirectUris: string[];
	scopes: string[];
}
export interface NativeRegistryUpdate {
	redirectUris?: string[];
	scopes?: string[];
	allowPublicLogin?: boolean;
}

export async function listRegisteredNativeClients(
	userId: string,
	organizationId: string,
) {
	await assertOrganizationManager(userId, organizationId);
	return await db.query.nativeOauthClient.findMany({
		where: { organizationId, deletedAt: { isNull: true } },
		orderBy: { createdAt: "asc" },
	});
}

export async function getRegisteredNativeClient(
	userId: string,
	organizationId: string,
	clientId: string,
) {
	await assertOrganizationManager(userId, organizationId);
	const client = await db.query.nativeOauthClient.findFirst({
		where: { clientId, organizationId, deletedAt: { isNull: true } },
	});
	if (!client) {
		throw new HTTPException(404, { message: "Native OAuth client not found" });
	}
	return client;
}

function validPolicy(
	clientId: string,
	redirectUris: string[],
	scopes: string[],
) {
	const parsed = nativeClientRegistrationSchema.safeParse({
		clientId,
		redirectUris,
		scopes,
	});
	if (
		!parsed.success ||
		redirectUris.length > 8 ||
		scopes.length > 32 ||
		redirectUris.some((uri) => uri.length > 2048)
	) {
		throw new HTTPException(400, {
			message: "Invalid native OAuth client policy",
		});
	}
	return parsed.data;
}

function requireUnreservedClient(clientId: string): void {
	if (parseNativeClients().some((client) => client.clientId === clientId)) {
		throw new HTTPException(409, {
			message: "Client ID is reserved by operator configuration",
		});
	}
}

export async function createRegisteredNativeClient(
	userId: string,
	organizationId: string,
	input: NativeRegistryCreate,
) {
	await assertOrganizationManager(userId, organizationId);
	if (!/^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/.test(input.name)) {
		throw new HTTPException(400, { message: "Invalid client name" });
	}
	const clientId = `org_${organizationId}_${input.name}`;
	requireUnreservedClient(clientId);
	const policy = validPolicy(clientId, input.redirectUris, input.scopes);
	const [client] = await db
		.insert(tables.nativeOauthClient)
		.values({ ...policy, organizationId, name: input.name })
		.onConflictDoNothing()
		.returning();
	if (!client) {
		throw new HTTPException(409, {
			message: "Client ID already registered or permanently retired",
		});
	}
	return client;
}

export async function mutateRegisteredNativeClient(
	userId: string,
	organizationId: string,
	clientId: string,
	operation: "update" | "revoke" | "delete",
	confirm: string,
	input: NativeRegistryUpdate = {},
	confirmation?: string,
) {
	await getRegisteredNativeClient(userId, organizationId, clientId);
	if (
		confirm !== clientId ||
		(operation === "delete" && confirmation !== "DELETE")
	) {
		throw new HTTPException(400, {
			message:
				"Explicit client ID confirmation required (delete also requires DELETE)",
		});
	}
	requireUnreservedClient(clientId);
	return await db.transaction(async (tx) => {
		await tx.execute(
			sql`SELECT client_id FROM ${tables.nativeOauthClient} WHERE client_id = ${clientId} AND organization_id = ${organizationId} FOR UPDATE`,
		);
		const existing = await tx.query.nativeOauthClient.findFirst({
			where: { clientId, organizationId, deletedAt: { isNull: true } },
		});
		if (!existing) {
			throw new HTTPException(404, {
				message: "Native OAuth client not found",
			});
		}
		const policy = validPolicy(
			clientId,
			input.redirectUris ?? existing.redirectUris,
			input.scopes ?? existing.scopes,
		);
		const [updated] = await tx
			.update(tables.nativeOauthClient)
			.set({
				redirectUris: policy.redirectUris,
				scopes: policy.scopes,
				allowPublicLogin: input.allowPublicLogin ?? existing.allowPublicLogin,
				revision: existing.revision + 1,
				...(operation === "delete" ? { deletedAt: new Date() } : {}),
			})
			.where(
				sql`${tables.nativeOauthClient.clientId} = ${clientId} AND ${tables.nativeOauthClient.organizationId} = ${organizationId}`,
			)
			.returning();
		await tx
			.delete(tables.nativeOauthCode)
			.where(sql`${tables.nativeOauthCode.clientId} = ${clientId}`);
		await tx
			.delete(tables.nativeOauthConsent)
			.where(sql`${tables.nativeOauthConsent.clientId} = ${clientId}`);
		await tx
			.update(tables.nativeOauthGrant)
			.set({ revokedAt: new Date() })
			.where(sql`${tables.nativeOauthGrant.clientId} = ${clientId}`);
		return updated;
	});
}
