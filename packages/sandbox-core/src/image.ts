import { existsSync, statSync } from "node:fs";
import { dirname, join } from "node:path";

import {
	buildImage,
	ensureImage,
	imageCreatedAt,
	imageExists,
	isMutableTag,
	pullImage,
} from "./docker.js";
import { defaultLogger, type SandboxLogger } from "./log.js";

// The default sandbox image. End users pull the published runtime from ghcr;
// they never have this repo, so they cannot (and need not) build it. Override
// via SANDBOX_DEFAULT_IMAGE — set it to LOCAL_IMAGE in this repo to build and
// test the image locally. Not tied to any specific tool — it currently ships
// Empryo but more may be added later. A binding may request another image.
export const DEFAULT_IMAGE =
	process.env.SANDBOX_DEFAULT_IMAGE ??
	"ghcr.io/meetploy/ploy-sandbox-runtime:latest";

// The local-build image tag. When this exact image is requested (e.g. via
// SANDBOX_DEFAULT_IMAGE=ploy-sandbox-runtime while developing in this repo), it
// is built from infra/sandbox/default.dockerfile instead of pulled. Keep in
// sync with the `sandbox:image` script in the root package.json.
export const LOCAL_IMAGE = "ploy-sandbox-runtime";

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
function resolveDefaultDockerfile(buildRuntime = false): {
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
	const dockerfile = join(
		root,
		buildRuntime
			? "infra/sandbox/build.dockerfile"
			: "infra/sandbox/default.dockerfile",
	);
	return existsSync(dockerfile) ? { dockerfile, context: root } : null;
}

/** mtime of a file, or null if it can't be read. */
function fileModifiedAt(path: string): Date | null {
	try {
		return statSync(path).mtime;
	} catch {
		return null;
	}
}

/**
 * Ensure the image for a launch is present and reasonably fresh. This runs only
 * on the container (re)launch path, not on every command, so refreshing here is
 * cheap in practice:
 *
 * - LOCAL_IMAGE is built from this repo's Dockerfile (so developing the image
 *   "just works"). It is rebuilt when missing or when the Dockerfile is newer
 *   than the built image — Docker's layer cache makes an up-to-date rebuild a
 *   no-op, so a stale image (e.g. one built before new tooling was added) is
 *   picked up without a forced full rebuild every launch.
 * - Any other image — including the published ghcr default that end users run —
 *   is pulled when missing. A mutable tag (`:latest`/untagged) is also re-pulled
 *   to pick up upstream changes; a pinned tag/digest is left alone. A failed
 *   refresh-pull of an image we already have is non-fatal.
 */
export async function ensureSandboxImage(
	image: string,
	logger: SandboxLogger = defaultLogger,
): Promise<void> {
	const exists = await imageExists(image);

	if (image === LOCAL_IMAGE || image === "ploy-build-runtime") {
		const build = resolveDefaultDockerfile(image === "ploy-build-runtime");
		if (build) {
			if (
				exists &&
				!(await imageOlderThanDockerfile(image, build.dockerfile))
			) {
				return;
			}
			logger.info(
				exists
					? "Rebuilding local sandbox image (Dockerfile changed)"
					: "Building local sandbox image",
				{ image, ...build },
			);
			await buildImage({ ...build, tag: image });
			return;
		}
		logger.warn(
			"Local sandbox image requested but Dockerfile not found; attempting pull",
			{ image },
		);
	}

	if (!exists) {
		await ensureImage(image);
		return;
	}
	// Already present: refresh mutable tags, leave pinned ones untouched.
	if (isMutableTag(image)) {
		logger.info("Refreshing sandbox image", { image });
		if (!(await pullImage(image))) {
			logger.warn("Failed to refresh sandbox image; using existing", { image });
		}
	}
}

/** True when the built image is older than its Dockerfile (needs a rebuild). */
async function imageOlderThanDockerfile(
	image: string,
	dockerfile: string,
): Promise<boolean> {
	const builtAt = await imageCreatedAt(image);
	const dockerfileAt = fileModifiedAt(dockerfile);
	if (!builtAt || !dockerfileAt) {
		return false;
	}
	return dockerfileAt.getTime() > builtAt.getTime();
}
