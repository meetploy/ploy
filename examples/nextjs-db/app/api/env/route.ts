import { NextResponse } from "next/server";

import { getPloyContext } from "@meetploy/nextjs";

/**
 * Returns environment variables from both process.env and env.vars (Ploy bindings).
 * Used by e2e tests to verify that env vars are properly injected via both mechanisms.
 */
export async function GET() {
	const { env } = getPloyContext();

	return NextResponse.json({
		processEnv: {
			APP_NAME: process.env.APP_NAME ?? null,
			CUSTOM_GREETING: process.env.CUSTOM_GREETING ?? null,
			RENAMED_SECRET: process.env.RENAMED_SECRET ?? null,
		},
		envVars: env.vars
			? {
					APP_NAME: env.vars.APP_NAME ?? null,
					CUSTOM_GREETING: env.vars.CUSTOM_GREETING ?? null,
					RENAMED_SECRET: env.vars.RENAMED_SECRET ?? null,
				}
			: null,
	});
}
