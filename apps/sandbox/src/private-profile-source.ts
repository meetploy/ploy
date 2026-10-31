import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, extname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const extension = extname(fileURLToPath(import.meta.url));
const core = fileURLToPath(
	new URL("../node_modules/@meetploy/sandbox-core/dist/", import.meta.url),
);
const sources = [
	...[
		"private-profile-source",
		"private-profile-install",
		"private-profile-runtime",
		"private-profile-proof",
		"private-profile-store",
		"private-profile-routes",
		"boat-runtime",
		"manager",
	].map((name) => join(here, name + extension)),
	...[
		"private-profile",
		"execution-lease",
		"private-profile-service",
		"creation-attempt",
		"process-start",
		"docker",
		"manager",
		"runtime",
	].map((name) => join(core, name + ".js")),
];
/** Binds hosted observations to actual deployed enforcement code, not an operator verification flag. */
export const PRIVATE_PROFILE_SOURCE_SHA256 = createHash("sha256")
	.update(
		JSON.stringify(
			sources.map((file) =>
				createHash("sha256").update(readFileSync(file)).digest("hex"),
			),
		),
	)
	.digest("hex");
