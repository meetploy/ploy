import Image from "../../opengraph-image";

export function generateStaticParams() {
	return [{ slug: ["image.png"] }, { slug: ["quick-start", "image.png"] }];
}

export async function GET() {
	return await Image();
}
