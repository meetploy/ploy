export async function GET(req: Request) {
	const res = await fetch("http://localhost:5555");
	const text = await res.text();
	return new Response(text);
}
