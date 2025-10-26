import * as esbuild from "esbuild";
import { globSync } from "glob";
import { execSync } from "child_process";

const isProduction = process.env.NODE_ENV === "production";

const entryPoints = globSync("src/**/*.ts", {
	ignore: ["**/*.spec.ts", "**/*.test.ts"],
});

console.log(
	`Building worker in ${isProduction ? "production" : "development"} mode...`,
);

try {
	await esbuild.build({
		entryPoints,
		outdir: "dist",
		format: "esm",
		platform: "node",
		target: "node20",
		sourcemap: true,
		...(isProduction && {
			drop: ["console"],
			minify: false,
		}),
	});

	console.log("TypeScript build completed");

	execSync("tsc --emitDeclarationOnly --outDir dist", { stdio: "inherit" });

	console.log("Type declarations generated");

	execSync("resolve-tspaths", { stdio: "inherit" });

	console.log("Import paths resolved");
	console.log("Build completed successfully!");
} catch (error) {
	console.error("Build failed:", error);
	process.exit(1);
}
