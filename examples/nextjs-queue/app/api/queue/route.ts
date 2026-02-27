import { NextResponse } from "next/server";

import { getPloyContext } from "@meetploy/nextjs";

export async function GET(request: Request) {
	const { env } = getPloyContext();
	const { searchParams } = new URL(request.url);

	// If list=true, fetch queue messages from the emulator
	if (searchParams.get("list") === "true") {
		try {
			const apiUrl =
				process.env.PLOY_MOCK_SERVER_URL || "http://localhost:4003";
			const response = await fetch(
				`${apiUrl}/api/queue/TASKS/messages?limit=20`,
			);
			if (!response.ok) {
				return NextResponse.json({
					success: true,
					messages: [],
				});
			}
			const rawData: unknown = await response.json();
			const data = rawData as { messages?: unknown[] };
			return NextResponse.json({
				success: true,
				messages: data.messages || [],
			});
		} catch {
			return NextResponse.json({
				success: true,
				messages: [],
			});
		}
	}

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
