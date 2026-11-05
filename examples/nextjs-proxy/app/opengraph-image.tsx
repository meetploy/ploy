import { readFile } from "node:fs/promises";
import { join } from "node:path";

export const contentType = "image/png";
export const alt = "Prerendered preview";

export default async function Image() {
	// A build-time dependency that is unavailable in the deployed worker.
	await readFile(join(process.cwd(), "package.json"));
	return new Response(
		Buffer.from(
			"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aU1sAAAAASUVORK5CYII=",
			"base64",
		),
		{ headers: { "content-type": contentType } },
	);
}
