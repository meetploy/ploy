import { createHash, timingSafeEqual } from "node:crypto";

import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";

import { readScopedRequestSignerContext } from "./execution-request-signer-bindings.js";
import {
	readNativeResourceOwnerSelection,
	readResourceOwnerCertification,
	readResourceOwnerPinMetadata,
} from "./execution-resource-owner-certification.js";

const scopeSchema = z
	.object({
		organizationId: z.string().min(1).max(256),
		projectId: z.string().min(1).max(256),
		bindingId: z.string().min(1).max(256).optional(),
	})
	.strict();
/** Internal API-to-Sandbox metadata only. Actual user/project authorization is owned by the API relay. */
export function createResourceOwnerControlRoutes() {
	if (arguments.length !== 0) {
		throw Error("RESOURCE_OWNER_UNAVAILABLE");
	}
	const routes = new Hono();
	routes.use("*", async (c, next) => {
		c.header("Cache-Control", "no-store");
		const token = process.env.SANDBOX_AUTH_TOKEN?.trim(),
			supplied = c.req.header("Authorization");
		if (
			!token ||
			!supplied ||
			!timingSafeEqual(
				createHash("sha256").update(`Bearer ${token}`).digest(),
				createHash("sha256").update(supplied).digest(),
			)
		) {
			return c.json({ code: "RESOURCE_OWNER_AUTH_REQUIRED" }, 401);
		}
		if (new URL(c.req.url).search) {
			return c.json({ code: "RESOURCE_OWNER_INVALID" }, 400);
		}
		return await next();
	});
	routes.use("*", bodyLimit({ maxSize: 8192 }));
	routes.post("/inspect", async (c) => {
		const parsed = scopeSchema.safeParse(await c.req.json().catch(() => null));
		if (!parsed.success) {
			return c.json({ code: "RESOURCE_OWNER_INVALID" }, 400);
		}
		const { bindingId, ...scope } = parsed.data;
		let requestSigner = null,
			native = null;
		try {
			requestSigner = readScopedRequestSignerContext({
				...scope,
				...(bindingId ? { bindingId } : {}),
			});
		} catch {
			/* Missing or ambiguous configured binding is unavailable, never synthesized. */
		}
		try {
			native = await readNativeResourceOwnerSelection(scope);
		} catch {
			/* Native observation remains optional metadata, not a fallback certificate. */
		}
		return c.json({ executionAuthorized: false, requestSigner, native });
	});
	routes.post("/certification", async (c) => {
		const parsed = scopeSchema
			.omit({ bindingId: true })
			.safeParse(await c.req.json().catch(() => null));
		if (!parsed.success) {
			return c.json({ code: "RESOURCE_OWNER_INVALID" }, 400);
		}
		try {
			return c.json({
				certificate: await readResourceOwnerCertification(parsed.data),
			});
		} catch {
			return c.json({ code: "RESOURCE_OWNER_CERTIFICATION_UNAVAILABLE" }, 503);
		}
	});
	routes.post("/pin-metadata", async (c) => {
		const parsed = scopeSchema
			.omit({ bindingId: true })
			.safeParse(await c.req.json().catch(() => null));
		if (!parsed.success) {
			return c.json({ code: "RESOURCE_OWNER_INVALID" }, 400);
		}
		try {
			return c.json({
				pinMetadata: await readResourceOwnerPinMetadata(parsed.data),
			});
		} catch {
			return c.json({ code: "RESOURCE_OWNER_PIN_UNAVAILABLE" }, 503);
		}
	});
	return routes;
}
