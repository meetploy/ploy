import { NextResponse } from "next/server";

import { getPloyContext } from "@meetploy/nextjs";

export async function GET(request: Request) {
	const { env } = getPloyContext();
	const url = new URL(request.url);
	const executionId = url.searchParams.get("id");

	if (!executionId) {
		return NextResponse.json(
			{
				success: false,
				error: "Execution ID is required",
			},
			{ status: 400 },
		);
	}

	try {
		const execution = await env.DATA_FLOW.getExecution(executionId);

		return NextResponse.json({
			success: true,
			execution,
		});
	} catch (error) {
		return NextResponse.json(
			{
				success: false,
				error: error instanceof Error ? error.message : String(error),
			},
			{ status: 500 },
		);
	}
}
