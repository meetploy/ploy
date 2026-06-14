import { existsSync } from "node:fs";
import { dirname, join } from "node:path";

import { buildImage, ensureImage, imageExists } from "./docker.js";
import { defaultLogger, type SandboxLogger } from "./log.js";

// The default sandbox image, built locally from infra/sandbox/default.dockerfile
// when missing. Not tied to any specific tool — it currently ships soulforge but
// more may be added later. A binding may request a different image to override.
export const DEFAULT_IMAGE =
	process.env.SANDBOX_DEFAULT_IMAGE ?? "ploy-sandbox:latest";

/** Walk up from a starting dir to the monorepo root (has pnpm-workspace.yaml). */
function findRepoRoot(start: string): string | null {
	let dir = start;
	for (let i = 0; i < 12; i++) {
		if (existsSync(join(dir, "pnpm-workspace.yaml"))) {
			return dir;
		}
		const parent = dirname(dir);
		if (parent === dir) {
			break;
		}
		dir = parent;
	}
	return null;
}

/** Resolve the default sandbox Dockerfile + build context, if available locally. */
function resolveDefaultDockerfile(): {
	dockerfile: string;
	context: string;
} | null {
	const explicit = process.env.SANDBOX_DEFAULT_DOCKERFILE;
	const context = process.env.SANDBOX_BUILD_CONTEXT;
	if (explicit && context) {
		return { dockerfile: explicit, context };
	}
	const root = findRepoRoot(process.cwd());
	if (!root) {
		return null;
	}
	const dockerfile = join(root, "infra/sandbox/default.dockerfile");
	return existsSync(dockerfile) ? { dockerfile, context: root } : null;
}

/**
 * Ensure the image for a launch is present. The default image is built from its
 * Dockerfile when missing (so local dev "just works"); any other image is
 * pulled from a registry.
 */
export async function ensureSandboxImage(
	image: string,
	logger: SandboxLogger = defaultLogger,
): Promise<void> {
	if (await imageExists(image)) {
		return;
	}
	if (image === DEFAULT_IMAGE) {
		const build = resolveDefaultDockerfile();
		if (build) {
			logger.info("Building default sandbox image", { image, ...build });
			await buildImage({ ...build, tag: image });
			return;
		}
		logger.warn(
			"Default sandbox image missing and Dockerfile not found; attempting pull",
			{ image },
		);
	}
	await ensureImage(image);
}
