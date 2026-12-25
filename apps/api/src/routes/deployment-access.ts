import { createRoute, OpenAPIHono } from "@hono/zod-openapi";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import { assertSessionActive } from "@/auth/session-check.js";

import {
	db,
	DeploymentProtection,
	findDeploymentAccessUser,
	isProjectHostname,
	issueDeploymentAccessCode,
	ProjectStatus,
} from "@meetploy/db";
import { getPlatformDomain } from "@meetploy/shared";

import type { ServerTypes } from "@/vars.js";

export const deploymentAccess = new OpenAPIHono<ServerTypes>();

const grantDeploymentAccess = createRoute({
	method: "post",
	path: "/grant",
	description:
		"Sign the current user in to a protected deployment. Returns the URL that hands the deployment host a single-use code.",
	request: {
		body: {
			content: {
				"application/json": {
					schema: z.object({
						projectId: z.string().min(1).max(64),
						// Scheme and host of the deployment the visitor opened.
						origin: z.string().url().max(300),
						// Path and query to return to on that host.
						path: z.string().max(4096).optional(),
					}),
				},
			},
		},
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({ redirectUrl: z.string() }),
				},
			},
			description: "Where to send the browser.",
		},
		403: {
			content: {
				"application/json": { schema: z.object({ message: z.string() }) },
			},
			description: "The user is not in the project's organization.",
		},
		404: {
			content: {
				"application/json": { schema: z.object({ message: z.string() }) },
			},
			description: "No protected deployment is served on this origin.",
		},
	},
});

/**
 * Plain HTTP only where the dashboard itself is served over it: a self-hosted
 * instance without TLS. There the visitor's Ploy session already travels
 * unencrypted, so refusing the deployment would protect nothing.
 */
function isAllowedProtocol(protocol: string): boolean {
	return (
		protocol === "https:" ||
		(protocol === "http:" &&
			(process.env.NODE_ENV !== "production" ||
				process.env.UI_URL?.startsWith("http://") === true))
	);
}

function isReturnPath(path: string): boolean {
	return path.startsWith("/") && !path.startsWith("//") && !path.includes("\\");
}

deploymentAccess.openapi(grantDeploymentAccess, async (c) => {
	const user = c.get("user");
	const session = c.get("session");
	if (!user || !session) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}
	const { projectId, origin, path } = c.req.valid("json");

	const notFound = () =>
		new HTTPException(404, {
			message: "No protected deployment is served on this URL",
		});

	const originUrl = new URL(origin);
	if (
		!isAllowedProtocol(originUrl.protocol) ||
		originUrl.username ||
		originUrl.password ||
		originUrl.origin !== origin.replace(/\/$/, "")
	) {
		throw notFound();
	}

	const project = await db.query.project.findFirst({
		where: { id: projectId, status: { ne: ProjectStatus.DELETED } },
		columns: { id: true, deploymentUrl: true, deploymentProtection: true },
	});
	if (
		!project ||
		project.deploymentProtection === DeploymentProtection.NONE ||
		!(await isProjectHostname(
			project,
			originUrl.hostname,
			getPlatformDomain(process.env),
		))
	) {
		throw notFound();
	}

	if (!(await findDeploymentAccessUser(user.id, project.id))) {
		return c.json(
			{
				message:
					"Your account is not a member of the organization that owns this deployment",
			},
			403,
		);
	}

	const code = await issueDeploymentAccessCode(user.id, {
		projectId: project.id,
		host: originUrl.hostname,
	});
	await assertSessionActive(session.id);
	const callback = new URL("/_ploy/access/callback", originUrl.origin);
	callback.searchParams.set("code", code);
	callback.searchParams.set("path", path && isReturnPath(path) ? path : "/");
	return c.json({ redirectUrl: callback.toString() }, 200);
});
