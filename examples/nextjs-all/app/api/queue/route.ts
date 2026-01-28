import { NextResponse } from "next/server";

import { getPloyContext } from "@meetploy/nextjs";

export async function GET() {
	const { env } = getPloyContext();

	try {
		// Send a message to the queue
		const { messageId } = await env.TASKS.send({
			action: "test",
			data: { timestamp: Date.now() },
		});

		return NextResponse.json({
			success: true,
			messageId,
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
		const body = (await request.json()) as { action?: string; data?: unknown };

		if (!body.action) {
			return NextResponse.json(
				{
					success: false,
					error: "Action is required",
				},
				{ status: 400 },
			);
		}

		const { messageId } = await env.TASKS.send({
			action: body.action,
			data: body.data || {},
		});

		return NextResponse.json({
			success: true,
			messageId,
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
