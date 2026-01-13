import { NextResponse } from "next/server";

import { getPloyContext } from "@meetploy/start/nextjs";

import type { D1Database } from "@meetploy/types";

export async function GET() {
	const { env } = getPloyContext<{ DB: D1Database }>();

	try {
		// Create the users table if it doesn't exist
		await env.DB.exec(`
			CREATE TABLE IF NOT EXISTS users (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				name TEXT NOT NULL,
				email TEXT UNIQUE NOT NULL,
				created_at DATETIME DEFAULT CURRENT_TIMESTAMP
			)
		`);

		return NextResponse.json({
			success: true,
			message: "Database initialized",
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
