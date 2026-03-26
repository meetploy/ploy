import { NextResponse } from "next/server";

export function GET() {
	try {
		throw new Error("Sentry test error");
	} catch {
		return NextResponse.json({
			message: "Test error triggered (Sentry would capture this if DSN is set)",
		});
	}
}
