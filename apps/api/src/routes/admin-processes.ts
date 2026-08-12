import { createRoute, OpenAPIHono } from "@hono/zod-openapi";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import { adminMiddleware } from "@/middleware/admin.js";

import {
	getWorkerProcessToggles,
	isWorkerProcessId,
	setWorkerProcessEnabled,
	WORKER_PROCESSES,
} from "@meetploy/cache";

import type { ServerTypes } from "@/vars.js";

export const adminProcesses = new OpenAPIHono<ServerTypes>();

adminProcesses.use("/*", adminMiddleware);

const adminProcessSchema = z.object({
	id: z.string(),
	label: z.string(),
	description: z.string(),
	kind: z.enum(["job", "processor"]),
	enabled: z.boolean(),
});

const listProcesses = createRoute({
	method: "get",
	path: "/processes",
	request: {},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						processes: z.array(adminProcessSchema),
					}),
				},
			},
			description: "Background worker processes and their enabled state.",
		},
	},
});

adminProcesses.openapi(listProcesses, async (c) => {
	const toggles = await getWorkerProcessToggles();

	return c.json({
		processes: WORKER_PROCESSES.map((process) => ({
			id: process.id,
			label: process.label,
			description: process.description,
			kind: process.kind,
			enabled: toggles[process.id],
		})),
	});
});

const updateProcess = createRoute({
	method: "patch",
	path: "/processes/{processId}",
	request: {
		params: z.object({
			processId: z.string(),
		}),
		body: {
			content: {
				"application/json": {
					schema: z.object({
						enabled: z.boolean(),
					}),
				},
			},
		},
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({
						process: adminProcessSchema,
					}),
				},
			},
			description: "Process toggle updated.",
		},
	},
});

adminProcesses.openapi(updateProcess, async (c) => {
	const { processId } = c.req.valid("param");
	const { enabled } = c.req.valid("json");

	if (!isWorkerProcessId(processId)) {
		throw new HTTPException(404, { message: "Unknown process" });
	}

	await setWorkerProcessEnabled(processId, enabled);

	const process = WORKER_PROCESSES.find((entry) => entry.id === processId)!;

	return c.json({
		process: {
			id: process.id,
			label: process.label,
			description: process.description,
			kind: process.kind,
			enabled,
		},
	});
});

export default adminProcesses;
