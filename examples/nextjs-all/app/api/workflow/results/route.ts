import { NextResponse } from "next/server";

import { getPloyContext } from "@meetploy/nextjs";

interface WorkflowResult {
	id: number;
	action: string;
	input_value: number;
	output_value: number;
	completed_at: string;
}

export async function GET() {
	const { env } = getPloyContext();

	try {
		// Query workflow results from the database
		const result = await env.DB.prepare(
			"SELECT * FROM workflow_results ORDER BY completed_at DESC LIMIT 100",
		).all<WorkflowResult>();

		return NextResponse.json({
			success: true,
			results: result.results,
			count: result.results.length,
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
