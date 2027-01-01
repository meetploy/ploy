import { createRoute, OpenAPIHono } from "@hono/zod-openapi";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import { requireProjectOrgRoleForMutations } from "@/middleware/organization-role.js";

import {
	and,
	db,
	eq,
	EnvironmentVariableKind,
	isUniqueViolationError,
	ProjectStatus,
	tables,
} from "@meetploy/db";
import { logger } from "@meetploy/logger";
import { configVersion, isReservedVariable } from "@meetploy/shared";

import type { ServerTypes } from "@/vars.js";

export const environmentVariables = new OpenAPIHono<ServerTypes>();
environmentVariables.use("/:projectId/*", requireProjectOrgRoleForMutations());

const publicEnvironmentVariableSchema = z.object({
	id: z.string(),
	createdAt: z.date(),
	updatedAt: z.date(),
	projectId: z.string(),
	key: z.string(),
	value: z.string().optional(),
	kind: z.enum(["secret", "plaintext"]),
	version: z.string().nullable().openapi({
		description:
			"Identifies the latest write of this variable. Random, never derived from the value. Null when nothing can be verified with it: the value was stored before versions existed, or Ploy may set a variable of this name itself.",
	}),
});

const createEnvironmentVariableSchema = z.object({
	key: z
		.string()
		.min(1)
		.regex(
			/^[A-Z_][A-Z0-9_]*$/,
			"Environment variable key must start with uppercase letter or underscore and contain only uppercase letters, numbers, and underscores",
		),
	value: z.string(),
	kind: z.enum(["secret", "plaintext"]).optional(),
});

const updateEnvironmentVariableSchema = z.object({
	key: z
		.string()
		.min(1)
		.regex(
			/^[A-Z_][A-Z0-9_]*$/,
			"Environment variable key must start with uppercase letter or underscore and contain only uppercase letters, numbers, and underscores",
		)
		.optional(),
	value: z.string().optional(),
	kind: z.enum(["secret", "plaintext"]).optional(),
	expectedKey: z.string().optional().openapi({
		description:
			"Update the variable only if this is still its key. Otherwise nothing is written and the response is 409. Does not rename the variable.",
	}),
});

function assertVariableNameAllowed(key: string): void {
	if (isReservedVariable(key)) {
		throw new HTTPException(400, {
			message: `${key} is set by Ploy and cannot be stored`,
		});
	}
}

function changedByAnotherRequest(): HTTPException {
	return new HTTPException(409, {
		message:
			"This environment variable was changed by another request. Reload it and try again.",
	});
}

function rethrowDuplicateKey(error: unknown): never {
	if (isUniqueViolationError(error)) {
		throw new HTTPException(409, {
			message: "An environment variable with this key already exists",
		});
	}
	throw error;
}

const listEnvironmentVariablesRoute = createRoute({
	method: "get",
	path: "/{projectId}",
	request: {
		params: z.object({
			projectId: z.string(),
		}),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						variables: z.array(publicEnvironmentVariableSchema.openapi({})),
					}),
				},
			},
			description: "Environment variables retrieved successfully.",
		},
	},
});

const createEnvironmentVariableRoute = createRoute({
	method: "post",
	path: "/{projectId}",
	request: {
		params: z.object({
			projectId: z.string(),
		}),
		body: {
			content: {
				"application/json": {
					schema: createEnvironmentVariableSchema,
				},
			},
		},
	},
	responses: {
		201: {
			content: {
				"application/json": {
					schema: z.object({
						variable: publicEnvironmentVariableSchema.openapi({}),
					}),
				},
			},
			description: "Environment variable created successfully.",
		},
		401: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
					}),
				},
			},
			description: "Unauthorized.",
		},
		404: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
					}),
				},
			},
			description: "Project not found.",
		},
		409: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
					}),
				},
			},
			description: "Environment variable already exists.",
		},
	},
});

const deleteEnvironmentVariableRoute = createRoute({
	method: "delete",
	path: "/{projectId}/{variableId}",
	request: {
		params: z.object({
			projectId: z.string(),
			variableId: z.string(),
		}),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
					}),
				},
			},
			description: "Environment variable deleted successfully.",
		},
		401: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
					}),
				},
			},
			description: "Unauthorized.",
		},
		404: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
					}),
				},
			},
			description: "Environment variable not found.",
		},
	},
});

const updateEnvironmentVariableRoute = createRoute({
	method: "patch",
	path: "/{projectId}/{variableId}",
	request: {
		params: z.object({
			projectId: z.string(),
			variableId: z.string(),
		}),
		body: {
			content: {
				"application/json": {
					schema: updateEnvironmentVariableSchema,
				},
			},
		},
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
						variable: publicEnvironmentVariableSchema.openapi({}),
					}),
				},
			},
			description: "Environment variable updated successfully.",
		},
		401: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
					}),
				},
			},
			description: "Unauthorized.",
		},
		404: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
					}),
				},
			},
			description: "Environment variable not found.",
		},
		409: {
			content: {
				"application/json": {
					schema: z.object({
						message: z.string(),
					}),
				},
			},
			description:
				"The key already exists, or another request changed the variable.",
		},
	},
});

environmentVariables.openapi(listEnvironmentVariablesRoute, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, {
			message: "Unauthorized",
		});
	}

	const { projectId } = c.req.param();

	const userOrgs = await db.query.userOrganization.findMany({
		where: {
			userId: {
				eq: user.id,
			},
		},
		with: {
			organization: true,
		},
	});

	const orgIds = userOrgs
		.filter(
			(
				uo,
			): uo is typeof uo & {
				organization: NonNullable<typeof uo.organization>;
			} => uo.organization !== null,
		)
		.map((uo) => uo.organization.id);

	const project = await db.query.project.findFirst({
		where: {
			id: {
				eq: projectId,
			},
			organizationId: {
				in: orgIds,
			},
		},
	});

	if (!project || project.status === ProjectStatus.DELETED) {
		throw new HTTPException(404, {
			message: "Project not found",
		});
	}

	const variables = await db.query.environmentVariable.findMany({
		where: {
			projectId: {
				eq: projectId,
			},
		},
	});

	const publicVariables = variables.map((v) => ({
		...v,
		value: v.kind === EnvironmentVariableKind.SECRET ? undefined : v.value,
		version: configVersion(v),
	}));

	return c.json({
		variables: publicVariables,
	});
});

environmentVariables.openapi(createEnvironmentVariableRoute, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, {
			message: "Unauthorized",
		});
	}

	const { projectId } = c.req.param();
	const {
		key,
		value,
		kind = "secret" as "secret" | "plaintext",
	} = c.req.valid("json");

	const userOrgs = await db.query.userOrganization.findMany({
		where: {
			userId: {
				eq: user.id,
			},
		},
		with: {
			organization: true,
		},
	});

	const orgIds = userOrgs
		.filter(
			(
				uo,
			): uo is typeof uo & {
				organization: NonNullable<typeof uo.organization>;
			} => uo.organization !== null,
		)
		.map((uo) => uo.organization.id);

	const project = await db.query.project.findFirst({
		where: {
			id: {
				eq: projectId,
			},
			organizationId: {
				in: orgIds,
			},
		},
	});

	if (!project || project.status === ProjectStatus.DELETED) {
		throw new HTTPException(404, {
			message: "Project not found",
		});
	}

	assertVariableNameAllowed(key);

	const existingVariable = await db.query.environmentVariable.findFirst({
		where: {
			projectId: {
				eq: projectId,
			},
			key: {
				eq: key,
			},
		},
	});

	if (existingVariable) {
		throw new HTTPException(409, {
			message: "An environment variable with this key already exists",
		});
	}

	const [newVariable] = await db
		.insert(tables.environmentVariable)
		.values({
			projectId,
			key,
			value,
			kind:
				kind === "secret"
					? EnvironmentVariableKind.SECRET
					: EnvironmentVariableKind.PLAINTEXT,
		})
		.returning()
		.catch(rethrowDuplicateKey);

	logger.info("Environment variable created", {
		projectId,
		key,
		kind,
	});

	const publicVariable = {
		...newVariable,
		value: kind === "secret" ? undefined : value,
		version: configVersion(newVariable),
	};

	return c.json(
		{
			variable: publicVariable,
		},
		201,
	);
});

environmentVariables.openapi(updateEnvironmentVariableRoute, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, {
			message: "Unauthorized",
		});
	}

	const { projectId, variableId } = c.req.param();
	const { key, value, kind, expectedKey } = c.req.valid("json");

	const userOrgs = await db.query.userOrganization.findMany({
		where: {
			userId: {
				eq: user.id,
			},
		},
		with: {
			organization: true,
		},
	});

	const orgIds = userOrgs
		.filter(
			(
				uo,
			): uo is typeof uo & {
				organization: NonNullable<typeof uo.organization>;
			} => uo.organization !== null,
		)
		.map((uo) => uo.organization.id);

	const project = await db.query.project.findFirst({
		where: {
			id: {
				eq: projectId,
			},
			organizationId: {
				in: orgIds,
			},
		},
	});

	if (!project || project.status === ProjectStatus.DELETED) {
		throw new HTTPException(404, {
			message: "Project not found",
		});
	}

	const variable = await db.query.environmentVariable.findFirst({
		where: {
			id: {
				eq: variableId,
			},
			projectId: {
				eq: projectId,
			},
		},
	});

	if (!variable) {
		throw new HTTPException(404, {
			message: "Environment variable not found",
		});
	}

	// The update below is bound to the key read here, so this holds for it too.
	if (expectedKey !== undefined && expectedKey !== variable.key) {
		throw changedByAnotherRequest();
	}

	const updateData: Record<string, unknown> = {};
	if (key !== undefined) {
		// An existing variable of a reserved name can still be changed or renamed.
		if (key !== variable.key) {
			assertVariableNameAllowed(key);
		}
		updateData.key = key;
	}
	if (value !== undefined) {
		updateData.value = value;
	}
	if (kind !== undefined) {
		// Prevent changing a secret to plaintext
		if (
			variable.kind === EnvironmentVariableKind.SECRET &&
			kind === "plaintext"
		) {
			throw new HTTPException(400, {
				message:
					"Cannot change a secret variable to plaintext. Delete and recreate the variable instead.",
			});
		}

		updateData.kind =
			kind === "secret"
				? EnvironmentVariableKind.SECRET
				: EnvironmentVariableKind.PLAINTEXT;
	}

	const [updatedVariable] = await db
		.update(tables.environmentVariable)
		.set(updateData)
		.where(
			// The checks above hold only for the row as it was read. Without this, a
			// request could bring back a reserved name or uncover a secret after
			// another one renamed the variable or made it secret.
			and(
				eq(tables.environmentVariable.id, variableId),
				eq(tables.environmentVariable.key, variable.key),
				eq(tables.environmentVariable.kind, variable.kind),
			),
		)
		.returning()
		.catch(rethrowDuplicateKey);

	if (!updatedVariable) {
		throw changedByAnotherRequest();
	}

	logger.info("Environment variable updated", {
		projectId,
		variableId,
		updatedKey: key !== undefined,
		updatedValue: value !== undefined,
		updatedKind: kind !== undefined,
	});

	const publicVariable = {
		...updatedVariable,
		value:
			updatedVariable.kind === EnvironmentVariableKind.SECRET
				? undefined
				: updatedVariable.value,
		version: configVersion(updatedVariable),
	};

	return c.json({
		message: "Environment variable updated successfully",
		variable: publicVariable,
	});
});

environmentVariables.openapi(deleteEnvironmentVariableRoute, async (c) => {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, {
			message: "Unauthorized",
		});
	}

	const { projectId, variableId } = c.req.param();

	const userOrgs = await db.query.userOrganization.findMany({
		where: {
			userId: {
				eq: user.id,
			},
		},
		with: {
			organization: true,
		},
	});

	const orgIds = userOrgs
		.filter(
			(
				uo,
			): uo is typeof uo & {
				organization: NonNullable<typeof uo.organization>;
			} => uo.organization !== null,
		)
		.map((uo) => uo.organization.id);

	const project = await db.query.project.findFirst({
		where: {
			id: {
				eq: projectId,
			},
			organizationId: {
				in: orgIds,
			},
		},
	});

	if (!project || project.status === ProjectStatus.DELETED) {
		throw new HTTPException(404, {
			message: "Project not found",
		});
	}

	const variable = await db.query.environmentVariable.findFirst({
		where: {
			id: {
				eq: variableId,
			},
			projectId: {
				eq: projectId,
			},
		},
	});

	if (!variable) {
		throw new HTTPException(404, {
			message: "Environment variable not found",
		});
	}

	await db
		.delete(tables.environmentVariable)
		.where(eq(tables.environmentVariable.id, variableId));

	logger.info("Environment variable deleted", {
		projectId,
		variableId,
		key: variable.key,
	});

	return c.json({
		message: "Environment variable deleted successfully",
	});
});

export default environmentVariables;
