import Image from "../../opengraph-image";

export function generateStaticParams() {
	return [{ slug: ["image.png"] }, { slug: ["quick-start", "image.png"] }];
}

export async function GET(
	_request: Request,
	{ params }: { params: Promise<{ slug: string[] }> },
) {
	const { slug } = await params;
	if (
		slug.join("/") !== "image.png" &&
		slug.join("/") !== "quick-start/image.png"
	) {
		return Response.json({ nonce: crypto.randomUUID() });
	}
	return await Image();
}
