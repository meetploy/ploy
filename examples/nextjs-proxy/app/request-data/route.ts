export const dynamic = "force-dynamic";

export function GET() {
	return Response.json({ nonce: crypto.randomUUID() });
}
