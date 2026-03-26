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
	output: 'standalone',
	outputFileTracingRoot: monorepoRoot,
	turbopack: {
		root: monorepoRoot,
	},
	async rewrites() {
		// In development, proxy /_ploy/auth/* to the mock server
		// PLOY_MOCK_SERVER_URL is set by `pnpm ploy dev`
		const mockServerUrl = process.env.PLOY_MOCK_SERVER_URL;
		if (process.env.NODE_ENV === 'development' && mockServerUrl) {
			return [
				{
					source: '/_ploy/auth/:path*',
					destination: `${mockServerUrl}/auth/:path*`,
				},
			];
		}
		return [];
	},
};

export default config;
