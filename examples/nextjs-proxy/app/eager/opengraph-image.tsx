import { readFile } from "node:fs/promises";
import { join } from "node:path";

import Image from "../opengraph-image";

export const contentType = "image/png";
export const alt = "Eager build-time dependency";

const file = readFile(join(process.cwd(), "package.json"));

export default async function EagerImage() {
	await file;
	return await Image();
}
