import { NextResponse } from "next/server";

import { getPloyContext } from "@meetploy/nextjs";

interface ProcessedMessage {
	id: number;
	message_id: string;
	queue_name: string;
	payload: string;
	processed_at: string;
}

export async function GET() {
	const { env } = getPloyContext();

	try {
		// Query processed messages from the database
		const result = await env.DB.prepare(
			"SELECT * FROM processed_messages ORDER BY processed_at DESC LIMIT 100",
		).all<ProcessedMessage>();

		return NextResponse.json({
			success: true,
			messages: result.results.map((msg) => ({
				...msg,
				payload: JSON.parse(msg.payload),
			})),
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
