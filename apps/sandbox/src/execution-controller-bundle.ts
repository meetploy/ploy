import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { builtinModules } from "node:module";

import { z } from "zod";

import {
	ExecutionAuthorityError,
	executionSignedBytes,
	parseExecutionJson,
} from "@meetploy/sandbox-core";

const hash = z.string().regex(/^[a-f0-9]{64}$/);
const pinSchema = z
	.object({ sha256: hash, bytes: z.number().int().min(1).max(1048576) })
	.strict();
const builtins = new Set(
	builtinModules.flatMap((name) => [
		name,
		name.startsWith("node:") ? name : `node:${name}`,
	]),
);
const manifestSchema = pinSchema
	.extend({
		version: z.literal(1),
		authorityClass: z.literal("root-controller-bundle"),
		nodeTarget: z.literal(22),
		entry: z.literal("apps/sandbox/src/execution-guest-controller-main.ts"),
		commands: z.tuple([
			z.literal("install"),
			z.literal("serve"),
			z.literal("observe"),
			z.literal("recipient-rpc"),
		]),
		externalImports: z
			.array(
				z
					.string()
					.max(200)
					.refine((name) => builtins.has(name)),
			)
			.min(1)
			.max(64),
		inputs: z
			.record(
				z
					.string()
					.min(1)
					.max(4096)
					.refine(
						(path) =>
							!path.startsWith("/") &&
							!/^[A-Za-z]:/.test(path) &&
							!path.includes("\\") &&
							!path.split("/").includes("..") &&
							!path.includes("/testing/") &&
							!path.includes(".spec.") &&
							!path.includes(".test."),
					),
				hash,
			)
			.refine(
				(values) =>
					Object.keys(values).length > 0 && Object.keys(values).length <= 1024,
			),
	})
	.strict();
export type ExecutionControllerBundle = Readonly<z.infer<typeof pinSchema>>;
interface Material {
	source: string;
	sha256: string;
	bytes: number;
}
const materials = new WeakMap<object, Readonly<Material>>();
function unavailable(): never {
	throw new ExecutionAuthorityError("EXECUTION_CONTROLLER_BUNDLE_UNAVAILABLE");
}
function readArtifact(
	name: "controller.mjs" | "manifest.json",
	max: number,
): Buffer {
	const path = new URL(`./guest-controller/${name}`, import.meta.url);
	const fd = openSync(
		path,
		constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
	);
	try {
		const before = fstatSync(fd);
		if (
			!before.isFile() ||
			before.nlink !== 1 ||
			(before.mode & 0o022) !== 0 ||
			before.size < 1 ||
			before.size > max
		) {
			return unavailable();
		}
		const buffer = Buffer.alloc(max + 1);
		let count = 0;
		let size: number;
		while (
			(size = readSync(fd, buffer, count, buffer.length - count, null)) > 0
		) {
			count += size;
			if (count > max) {
				return unavailable();
			}
		}
		const bytes = buffer.subarray(0, count);
		const after = fstatSync(fd);
		if (
			!after.isFile() ||
			after.nlink !== 1 ||
			(after.mode & 0o022) !== 0 ||
			before.dev !== after.dev ||
			before.ino !== after.ino ||
			before.size !== after.size ||
			bytes.length !== before.size
		) {
			return unavailable();
		}
		return bytes;
	} finally {
		closeSync(fd);
	}
}
/** SERVER build-artifact recognition only, NOT a live operation handle or execution authority. Fixed compiled-module-relative paths; no caller path/source, inferred pin, default or binding rewrite. */
export function loadExecutionControllerBundle(
	expectedPin: unknown,
): ExecutionControllerBundle {
	try {
		if (executionSignedBytes(expectedPin).length > 4096) {
			return unavailable();
		}
		const pin = pinSchema.parse(expectedPin);
		const manifest = manifestSchema.parse(
			parseExecutionJson(
				new TextDecoder("utf-8", { fatal: true }).decode(
					readArtifact("manifest.json", 65536),
				),
			),
		);
		if (manifest.sha256 !== pin.sha256 || manifest.bytes !== pin.bytes) {
			return unavailable();
		}
		const bytes = readArtifact("controller.mjs", 1048576);
		if (
			bytes.length !== pin.bytes ||
			createHash("sha256").update(bytes).digest("hex") !== pin.sha256
		) {
			return unavailable();
		}
		const source = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
		if (!Buffer.from(source, "utf8").equals(bytes)) {
			return unavailable();
		}
		const bundle = Object.freeze({ ...pin });
		materials.set(bundle, Object.freeze({ ...pin, source }));
		return bundle;
	} catch {
		return unavailable();
	}
}
/** An exact in-process artifact handle is required; serialized descriptors cannot supply source material. This still grants no Root/dispatch authority. */
export function executionControllerBundleMaterial(
	bundle: ExecutionControllerBundle,
): Readonly<Material> {
	if (!bundle || typeof bundle !== "object") {
		return unavailable();
	}
	const material = materials.get(bundle);
	if (!material) {
		return unavailable();
	}
	return material;
}
