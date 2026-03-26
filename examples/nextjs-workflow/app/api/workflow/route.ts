import { NextResponse } from "next/server";

import { getPloyContext } from "@meetploy/nextjs";

export async function GET(request: Request) {
	const { env } = getPloyContext();
	const url = new URL(request.url);
	const executionId = url.searchParams.get("executionId");
	const list = url.searchParams.get("list");
	const apiUrl = process.env.PLOY_MOCK_SERVER_URL ?? "http://localhost:4003";

	try {
		// If list=true, fetch workflow executions from the emulator
		if (list === "true") {
			try {
				const response = await fetch(
					`${apiUrl}/api/workflow/DATA_FLOW/executions?limit=20`,
				);
				if (!response.ok) {
					return NextResponse.json({
						success: true,
						executions: [],
					});
				}
				const rawData: unknown = await response.json();
				const data = rawData as { executions?: unknown[] };
				return NextResponse.json({
					success: true,
					executions: data.executions ?? [],
				});
			} catch {
				return NextResponse.json({
					success: true,
					executions: [],
				});
			}
		}

		// If executionId is provided, get workflow status
		if (executionId) {
			const execution = await env.DATA_FLOW.getExecution(executionId);
			try {
				const response = await fetch(
					`${apiUrl}/api/workflow/DATA_FLOW/executions/${executionId}`,
				);
				if (response.ok) {
					const rawData: unknown = await response.json();
					const data = rawData as {
						execution?: unknown;
						steps?: unknown[];
					};
					return NextResponse.json({
						success: true,
						execution: data.execution ?? execution,
						steps: data.steps ?? [],
					});
				}
			} catch {
				// Fall back to the workflow binding response when the emulator API is unavailable.
			}
			return NextResponse.json({
				success: true,
				execution: {
					id: execution.id,
					status: execution.status,
					input: execution.input,
					output: execution.output,
				},
				steps: [],
			});
		}

		// Otherwise trigger the workflow with default values
		const result = await env.DATA_FLOW.trigger({
			action: "double",
			value: 21,
		});

		return NextResponse.json({
			success: true,
			executionId: result.executionId,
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

export async function POST(request: Request) {
	const { env } = getPloyContext();

	try {
		const body = (await request.json()) as { action?: string; value?: number };

		if (!body.action || body.value === undefined) {
			return NextResponse.json(
				{
					success: false,
					error: "Action and value are required",
				},
				{ status: 400 },
			);
		}

		const { executionId } = await env.DATA_FLOW.trigger({
			action: body.action,
			value: body.value,
		});

		return NextResponse.json({
			success: true,
			executionId,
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
