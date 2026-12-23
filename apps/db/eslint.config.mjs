import lint from "../../eslint.config.mjs";

/** @type {import("eslint").Linter.Config[]} */
export default [
	...lint,
	// scripts/ are standalone tsx utilities outside the build tsconfig.
	{ ignores: ["scripts/**", "dist"] },
	{
		files: ["test/**/*.ts"],
		languageOptions: { parserOptions: { project: "./test/tsconfig.json" } },
	},
];
