import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { HTTPException } from "hono/http-exception";

import {
	db,
	EmailInboundStatus,
	OrganizationStatus,
	ProjectStatus,
} from "@meetploy/db";
import {
	EmailError,
	forwardInboundEmail,
	replyToInboundEmail,
	sendWorkerEmail,
} from "@meetploy/email";
import { setDiagnosticOrganization } from "@meetploy/instrumentation";
import { MAX_FORWARD_EMAIL_BYTES } from "@meetploy/shared";

import type { Context } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";

/** Two maximum-size bodies plus headers and recipients. */
const MAX_SEND_REQUEST_BYTES = 12 * 1024 * 1024;

const tooLarge = (c: Context) =>
	c.json({ code: "invalid_request", message: "The email is too large." }, 413);

async function resolveProject(c: Context) {
	const projectId = c.req.param("projectId") ?? "";
	const deploymentId = c.req.param("deploymentId") ?? "";
	const deployment = await db.query.deployment.findFirst({
		where: { id: deploymentId, projectId },
		columns: { id: true },
		with: {
			project: {
				columns: { id: true, organizationId: true, status: true },
				with: {
					organization: { columns: { status: true } },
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
	const { project } = deployment;
	setDiagnosticOrganization(c, project.organizationId);
	if (
		project.status !== ProjectStatus.ACTIVE ||
		project.organization?.status !== OrganizationStatus.ACTIVE
	) {
		throw new HTTPException(403, {
			message: "The project or organization is not active",
		});
	}
	return project;
}

/**
 * A received email of the calling project that its worker may still act on.
 * Messages of other projects are reported as missing.
 */
async function resolveInbound(c: Context, projectId: string) {
	const inbound = await db.query.emailInbound.findFirst({
		where: { id: { eq: c.req.param("inboundId") ?? "" } },
	});
	if (
		!inbound?.projectId ||
		inbound.projectId !== projectId ||
		inbound.status === EmailInboundStatus.DROPPED
	) {
		throw new HTTPException(404, { message: "Received email not found" });
	}
	return { ...inbound, projectId: inbound.projectId };
}

/** Runs a send and answers refusals with their status and code. */
async function respond(
	c: Context,
	send: () => Promise<{ id: string; messageId?: string }>,
): Promise<Response> {
	try {
		const sent = await send();
		return c.json({ id: sent.id, messageId: sent.messageId });
	} catch (error) {
		if (error instanceof EmailError) {
			return c.json(
				{ code: error.code, message: error.message },
				error.status as ContentfulStatusCode,
			);
		}
		throw error;
	}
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
	bodyLimit({ maxSize: MAX_SEND_REQUEST_BYTES, onError: tooLarge }),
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
		const routes = await db.query.emailRoute.findMany({
			where: { projectId: { eq: project.id } },
			columns: { pattern: true },
		});

		const message: unknown = await c.req.json().catch(() => null);
		return await respond(c, () =>
			sendWorkerEmail({
				organizationId: project.organizationId,
				projectId: project.id,
				policy: {
					defaultFrom: binding.fromAddress,
					allowedFrom: binding.allowedFrom,
					receive: routes.map((route) => route.pattern),
				},
				message,
			}),
		);
	},
);

emailRoutes.post(
	"/inbound/:inboundId/reply",
	bodyLimit({ maxSize: MAX_SEND_REQUEST_BYTES, onError: tooLarge }),
	async (c) => {
		const project = await resolveProject(c);
		const inbound = await resolveInbound(c, project.id);
		const options: unknown = await c.req.json().catch(() => null);
		return await respond(c, () => replyToInboundEmail(inbound, options));
	},
);

emailRoutes.post(
	"/inbound/:inboundId/forward",
	bodyLimit({ maxSize: MAX_FORWARD_EMAIL_BYTES, onError: tooLarge }),
	async (c) => {
		const project = await resolveProject(c);
		const inbound = await resolveInbound(c, project.id);
		let headers: unknown = undefined;
		const rawHeaders = c.req.header("X-Email-Headers");
		if (rawHeaders) {
			try {
				headers = JSON.parse(rawHeaders) as unknown;
			} catch {
				return c.json(
					{ code: "invalid_request", message: "Invalid forward headers." },
					400,
				);
			}
		}
		const raw = new Uint8Array(await c.req.arrayBuffer());
		return await respond(c, () =>
			forwardInboundEmail(inbound, {
				rcptTo: c.req.query("to") ?? "",
				raw,
				headers,
				relayReplies: c.req.query("relay") === "1",
				subjectTag: c.req.query("tag") === "1",
			}),
		);
	},
);
