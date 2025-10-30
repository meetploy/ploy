export async function GET(request: Request) {
	const { searchParams } = new URL(request.url);
	const url = searchParams.get("url");

	if (!url) {
		return new Response("Missing 'url' query parameter", { status: 400 });
	}

	const res = await fetch(url);
	const data = await res.text();
	return new Response("text: " + data);
}
