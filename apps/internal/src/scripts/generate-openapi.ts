import { writeFileSync } from "node:fs";
import { resolve } from "node:path";

import { app, config } from "@/index.js";

import { logger } from "@meetploy/logger";

function generateOpenAPI() {
	const spec = (
		app as { getOpenAPIDocument: (config: unknown) => unknown }
	).getOpenAPIDocument(config) as Record<string, unknown>;

	const outputPath = resolve("openapi.json");
	writeFileSync(outputPath, JSON.stringify(spec, null, 2));

	logger.info(`OpenAPI spec generated at ${outputPath}`);
	process.exit(0);
}

try {
	generateOpenAPI();
} catch (err: unknown) {
	logger.error(
		"Failed to generate OpenAPI",
		err instanceof Error ? err : new Error(String(err)),
	);
	process.exit(1);
}
