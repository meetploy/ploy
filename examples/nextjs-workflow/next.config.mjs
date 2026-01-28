import { dirname, join } from "path";
import { fileURLToPath } from "url";

// Initialize Ploy bindings for development
// This only runs during `next dev`, not during `next build`
if (process.env.NODE_ENV === "development") {
	const { initPloyForDev } = await import("@meetploy/nextjs");
	// Get the port from the command line args or default to 3000
	const port = process.env.PORT || 3000;
	await initPloyForDev({
		// Enable workflow execution by specifying the handler URL
		workflowHandlerUrl: `http://localhost:${port}/api/workflow-handler`,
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

export default config;
