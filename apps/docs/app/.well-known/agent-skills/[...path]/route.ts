import { agentSkillFiles } from "@/lib/agent-skills";

export const dynamic = "force-static";
export const dynamicParams = false;

export async function generateStaticParams() {
	const files = await agentSkillFiles();
	return [...files.keys()].map((path) => ({ path: path.split("/") }));
}

export async function GET(
	_request: Request,
	{ params }: { params: Promise<{ path: string[] }> },
) {
	const path = (await params).path.join("/");
	const content = (await agentSkillFiles()).get(path);
	if (content === undefined) {
		return new Response("Not found", { status: 404 });
	}

	return new Response(content, {
		headers: {
			"Content-Type": path.endsWith(".json")
				? "application/json; charset=utf-8"
				: "text/markdown; charset=utf-8",
		},
	});
}
