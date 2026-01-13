import { NextResponse } from "next/server";

import { getPloyContext } from "@meetploy/start/nextjs";

import type { D1Database } from "@meetploy/types";

interface User {
	id: number;
	name: string;
	email: string;
	created_at: string;
}

export async function GET() {
	const { env } = getPloyContext<{ DB: D1Database }>();

	try {
		const result = await env.DB.prepare("SELECT * FROM users").all<User>();

		return NextResponse.json({
			success: true,
			users: result.results,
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

export async function POST(request: Request) {
	const { env } = getPloyContext<{ DB: D1Database }>();

	try {
		const body = (await request.json()) as { name?: string; email?: string };

		if (!body.name || !body.email) {
			return NextResponse.json(
				{
					success: false,
					error: "Name and email are required",
				},
				{ status: 400 },
			);
		}

		const result = await env.DB.prepare(
			"INSERT INTO users (name, email) VALUES (?, ?)",
		)
			.bind(body.name, body.email)
			.run();

		return NextResponse.json({
			success: true,
			meta: result.meta,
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
