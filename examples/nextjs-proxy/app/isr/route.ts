export const revalidate = 1;

export function GET() {
	return Response.json({ nonce: crypto.randomUUID() });
}
