import {
	GUIDE_SECTION_KEYS,
	guideHubMarkdown,
	isGuideSection,
} from "@/lib/guides";
import { markdownResponse } from "@/lib/markdown-mirror";
import { canonical } from "@/lib/seo";

export const dynamic = "force-static";

/** Markdown versions of the guide hub pages, reached as /learn.md and so on. */
export function generateStaticParams() {
	return GUIDE_SECTION_KEYS.map((section) => ({ section }));
}

export async function GET(
	_request: Request,
	{ params }: { params: Promise<{ section: string }> },
) {
	const { section } = await params;
	if (!isGuideSection(section)) {
		return new Response("Not found", { status: 404 });
	}

	return markdownResponse(
		`${await guideHubMarkdown(section)}\n`,
		canonical(`/${section}`),
	);
}
