import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { HTTPException } from "hono/http-exception";

import { db } from "@meetploy/db";
import { EmailError, sendWorkerEmail } from "@meetploy/email";
import { setDiagnosticOrganization } from "@meetploy/instrumentation";

import type { Context } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";

/** Two maximum-size bodies plus headers and recipients. */
const MAX_SEND_REQUEST_BYTES = 12 * 1024 * 1024;

async function resolveProject(c: Context) {
	const projectId = c.req.param("projectId") ?? "";
	const deploymentId = c.req.param("deploymentId") ?? "";
	const deployment = await db.query.deployment.findFirst({
		where: { id: deploymentId, projectId },
		columns: { id: true },
		with: {
			project: {
				columns: { id: true, organizationId: true },
				with: {
					emailBinding: {
						columns: {
							bindingName: true,
							fromAddress: true,
							allowedFrom: true,
						},
					},
				},
			},
		},
	});
	if (!deployment?.project) {
		throw new HTTPException(404, { message: "Deployment not found" });
	}
	setDiagnosticOrganization(c, deployment.project.organizationId);
	return deployment.project;
}

/**
 * Ploy Email for worker code, mounted at
 * `/runtime/:projectId/:deploymentId/email`. Reached only through the
 * handler's scoped internal service, which pins the path to the calling
 * deployment.
 */
export const emailRoutes = new Hono();

emailRoutes.post(
	"/send",
	bodyLimit({
		maxSize: MAX_SEND_REQUEST_BYTES,
		onError: (c) =>
			c.json(
				{ code: "invalid_request", message: "The email is too large." },
				413,
			),
	}),
	async (c) => {
		const project = await resolveProject(c);
		const binding = project.emailBinding;
		if (!binding?.bindingName) {
			return c.json(
				{
					code: "email_not_configured",
					message: "Set email.binding in ploy.yaml to send email.",
				},
				404,
			);
		}

		const message: unknown = await c.req.json().catch(() => null);
		try {
			const sent = await sendWorkerEmail({
				organizationId: project.organizationId,
				projectId: project.id,
				policy: {
					defaultFrom: binding.fromAddress,
					allowedFrom: binding.allowedFrom,
					receive: [],
				},
				message,
			});
			return c.json({ id: sent.id });
		} catch (error) {
			if (error instanceof EmailError) {
				return c.json(
					{ code: error.code, message: error.message },
					error.status as ContentfulStatusCode,
				);
			}
			throw error;
		}
	},
);
