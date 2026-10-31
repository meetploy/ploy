import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import { HTTPException } from "hono/http-exception";

import { nativeClientRegistrationSchema } from "@/services/native-oauth-policy.js";
import {
	createRegisteredNativeClient,
	getRegisteredNativeClient,
	listRegisteredNativeClients,
	mutateRegisteredNativeClient,
} from "@/services/native-oauth-registry.js";

import type { ServerTypes } from "@/vars.js";
import type { Context } from "hono";

const params = z.object({ orgId: z.string().min(1).max(128) });
const clientParams = params.extend({ clientId: z.string().min(1).max(128) });
const row = z.object({
	clientId: z.string(),
	organizationId: z.string(),
	name: z.string(),
	redirectUris: z.array(z.string()),
	scopes: z.array(z.string()),
	allowPublicLogin: z.boolean(),
	revision: z.number().int(),
	deletedAt: z.string().nullable(),
	createdAt: z.string(),
	updatedAt: z.string(),
});
const response = {
	description: "Registered native client",
	content: { "application/json": { schema: z.object({ client: row }) } },
};
const error = {
	description: "Request denied",
	content: {
		"application/json": { schema: z.object({ message: z.string() }) },
	},
};
const errors = { 400: error, 401: error, 403: error, 404: error, 409: error };
const createBody = z
	.object({
		name: z.string().regex(/^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/),
		redirectUris: nativeClientRegistrationSchema.shape.redirectUris,
		scopes: nativeClientRegistrationSchema.shape.scopes,
	})
	.strict();
const confirmBody = z.object({ confirm: z.string().min(1).max(128) }).strict();
const updateBody = z
	.object({
		confirm: z.string().min(1).max(128),
		redirectUris: nativeClientRegistrationSchema.shape.redirectUris.optional(),
		scopes: nativeClientRegistrationSchema.shape.scopes.optional(),
		allowPublicLogin: z.boolean().optional(),
	})
	.strict()
	.refine(
		(input) =>
			input.redirectUris !== undefined ||
			input.scopes !== undefined ||
			input.allowPublicLogin !== undefined,
	);
const root = "/{orgId}/oauth/native/clients";
const item = `${root}/{clientId}`;

function userId(c: Context<ServerTypes>): string {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}
	return user.id;
}
function present(
	client: Awaited<ReturnType<typeof getRegisteredNativeClient>>,
) {
	return {
		...client,
		createdAt: client.createdAt.toISOString(),
		updatedAt: client.updatedAt.toISOString(),
		deletedAt: client.deletedAt?.toISOString() ?? null,
	};
}

export const nativeOauthClients = new OpenAPIHono<ServerTypes>();

nativeOauthClients.openapi(
	createRoute({
		method: "get",
		path: root,
		request: { params },
		responses: {
			200: {
				description: "Organization native clients (not env registrations)",
				content: {
					"application/json": { schema: z.object({ clients: z.array(row) }) },
				},
			},
			...errors,
		},
	}),
	async (c) => {
		const clients = await listRegisteredNativeClients(
			userId(c),
			c.req.valid("param").orgId,
		);
		return c.json({ clients: clients.map(present) }, 200);
	},
);
nativeOauthClients.openapi(
	createRoute({
		method: "post",
		path: root,
		request: {
			params,
			body: {
				required: true,
				content: { "application/json": { schema: createBody } },
			},
		},
		responses: { 201: response, ...errors },
	}),
	async (c) => {
		const client = await createRegisteredNativeClient(
			userId(c),
			c.req.valid("param").orgId,
			c.req.valid("json"),
		);
		return c.json({ client: present(client) }, 201);
	},
);
nativeOauthClients.openapi(
	createRoute({
		method: "get",
		path: item,
		request: { params: clientParams },
		responses: { 200: response, ...errors },
	}),
	async (c) => {
		const p = c.req.valid("param");
		return c.json(
			{
				client: present(
					await getRegisteredNativeClient(userId(c), p.orgId, p.clientId),
				),
			},
			200,
		);
	},
);
nativeOauthClients.openapi(
	createRoute({
		method: "patch",
		path: item,
		request: {
			params: clientParams,
			body: {
				required: true,
				content: { "application/json": { schema: updateBody } },
			},
		},
		responses: { 200: response, ...errors },
	}),
	async (c) => {
		const p = c.req.valid("param");
		const { confirm, ...changes } = c.req.valid("json");
		return c.json(
			{
				client: present(
					await mutateRegisteredNativeClient(
						userId(c),
						p.orgId,
						p.clientId,
						"update",
						confirm,
						changes,
					),
				),
			},
			200,
		);
	},
);
nativeOauthClients.openapi(
	createRoute({
		method: "delete",
		path: item,
		request: {
			params: clientParams,
			body: {
				required: true,
				content: {
					"application/json": {
						schema: confirmBody.extend({ confirmation: z.literal("DELETE") }),
					},
				},
			},
		},
		responses: {
			200: {
				description: "Client permanently retired",
				content: {
					"application/json": {
						schema: z.object({ deleted: z.literal(true) }),
					},
				},
			},
			...errors,
		},
	}),
	async (c) => {
		const p = c.req.valid("param");
		const body = c.req.valid("json");
		await mutateRegisteredNativeClient(
			userId(c),
			p.orgId,
			p.clientId,
			"delete",
			body.confirm,
			{},
			body.confirmation,
		);
		return c.json({ deleted: true as const }, 200);
	},
);
nativeOauthClients.openapi(
	createRoute({
		method: "post",
		path: `${item}/revoke`,
		request: {
			params: clientParams,
			body: {
				required: true,
				content: { "application/json": { schema: confirmBody } },
			},
		},
		responses: { 200: response, ...errors },
	}),
	async (c) => {
		const p = c.req.valid("param");
		return c.json(
			{
				client: present(
					await mutateRegisteredNativeClient(
						userId(c),
						p.orgId,
						p.clientId,
						"revoke",
						c.req.valid("json").confirm,
					),
				),
			},
			200,
		);
	},
);
