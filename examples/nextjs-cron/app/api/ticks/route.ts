import { NextResponse } from "next/server";

import { getPloyContext } from "@meetploy/nextjs";

interface CronTick {
	id: number;
	cron: string;
	scheduled_time: number;
}

export async function GET() {
	const { env } = getPloyContext();

	try {
		const result = await env.DB.prepare(
			"SELECT * FROM cron_ticks ORDER BY id",
		).all<CronTick>();

		return NextResponse.json({
			success: true,
			ticks: result.results,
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
