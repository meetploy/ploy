import { writeFileSync } from "node:fs";
import { resolve } from "node:path";

import { app } from "@/index.js";

import { logger } from "@ploy/logger";

const spec = app.getOpenAPIDocument({
	servers: [
		{
			url: process.env.DEPLOYMENT_RESOLVER_URL || "http://localhost:4003",
		},
	],
	openapi: "3.0.0",
	info: {
		version: "1.0.0",
		title: "Deployment Resolver API",
	},
});

const outputPath = resolve("openapi.json");
writeFileSync(outputPath, JSON.stringify(spec, null, 2));

logger.info(`OpenAPI spec generated at ${outputPath}`);
