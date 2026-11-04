import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { builtinModules, createRequire } from "node:module";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
const root = resolve(dirname(fileURLToPath(import.meta.url)), ".."),
	require = createRequire(import.meta.url);
export async function buildExecutionGuestController(
	outputDirectory = resolve(root, "apps/sandbox/dist/guest-controller"),
) {
	const esbuild = createRequire(require.resolve("vite"))("esbuild");
	const output = resolve(outputDirectory, "controller.mjs");
	const result = await esbuild.build({
		absWorkingDir: root,
		entryPoints: ["apps/sandbox/src/execution-guest-controller-main.ts"],
		outfile: output,
		bundle: true,
		platform: "node",
		format: "esm",
		target: "node22",
		mainFields: ["module", "main"],
		treeShaking: true,
		charset: "utf8",
		legalComments: "none",
		sourcemap: false,
		write: false,
		metafile: true,
		logLevel: "silent",
	});
	if (result.outputFiles.length !== 1)
		throw new Error("Unexpected controller bundle outputs");
	const bytes = result.outputFiles[0].contents;
	if (bytes.length > 1048576)
		throw new Error("Controller bundle exceeds protected helper bound");
	const builtins = new Set(
		builtinModules.flatMap((name) => [
			name,
			name.startsWith("node:") ? name : `node:${name}`,
		]),
	);
	const imports = [
		...new Set(
			Object.values(result.metafile.outputs).flatMap((row) =>
				row.imports.filter((item) => item.external).map((item) => item.path),
			),
		),
	].sort();
	if (imports.some((name) => !builtins.has(name)))
		throw new Error("Controller has an unbundled runtime dependency");
	const inputs = {};
	for (const name of Object.keys(result.metafile.inputs).sort()) {
		if (
			isAbsolute(name) ||
			name.startsWith("../") ||
			name.includes("/testing/") ||
			name.includes(".spec.")
		)
			throw new Error("Controller contains an invalid source input");
		inputs[name] = createHash("sha256")
			.update(readFileSync(resolve(root, name)))
			.digest("hex");
	}
	const manifest = {
		version: 1,
		authorityClass: "root-controller-bundle",
		sha256: createHash("sha256").update(bytes).digest("hex"),
		bytes: bytes.length,
		nodeTarget: 22,
		entry: "apps/sandbox/src/execution-guest-controller-main.ts",
		commands: ["install", "serve", "observe", "recipient-rpc"],
		externalImports: imports,
		inputs,
	};
	mkdirSync(outputDirectory, { recursive: true });
	writeFileSync(output, bytes, { mode: 0o644 });
	writeFileSync(
		resolve(outputDirectory, "manifest.json"),
		JSON.stringify(manifest, null, 2) + "\n",
	);
	return {
		sha256: manifest.sha256,
		bytes: manifest.bytes,
		output,
		manifest: resolve(outputDirectory, "manifest.json"),
	};
}
if (
	process.argv[1] &&
	resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
	const args = process.argv.slice(2);
	if (args.length > 1)
		throw new Error("Expected optional output directory only");
	const result = await buildExecutionGuestController(
		args[0] ? resolve(args[0]) : undefined,
	);
	process.stdout.write(JSON.stringify(result) + "\n");
}
