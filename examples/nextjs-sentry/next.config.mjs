import { withSentryConfig } from "@sentry/nextjs";
import { dirname, join } from "path";
import { fileURLToPath } from "url";

// Initialize Ploy bindings for development (non-blocking)
// This only runs during `next dev`, not during `next build`
if (process.env.NODE_ENV === "development") {
	import("@meetploy/nextjs").then(({ initPloyForDev }) => {
		initPloyForDev();
	});
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

// Monorepo root for proper standalone output structure
const monorepoRoot = join(__dirname, "../../");

/** @type {import('next').NextConfig} */
const config = {
	output: "standalone",
	outputFileTracingRoot: monorepoRoot,
	turbopack: {
		root: monorepoRoot,
	},
};

export default withSentryConfig(config, {
	// Suppress source map upload (no auth token in test)
	silent: true,

	// Disable source map upload and telemetry
	sourcemaps: {
		disable: true,
	},
	telemetry: false,
});
