import { NextResponse } from "next/server";

import { getPloyContext } from "@meetploy/nextjs";

export async function GET() {
	const { env } = getPloyContext();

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

		// Create table for tracking processed queue messages
		await env.DB.exec(`
			CREATE TABLE IF NOT EXISTS processed_messages (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				message_id TEXT NOT NULL,
				queue_name TEXT NOT NULL,
				payload TEXT,
				processed_at TEXT NOT NULL
			)
		`);

		// Create table for tracking workflow results
		await env.DB.exec(`
			CREATE TABLE IF NOT EXISTS workflow_results (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				action TEXT NOT NULL,
				input_value INTEGER NOT NULL,
				output_value INTEGER NOT NULL,
				completed_at TEXT NOT NULL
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
