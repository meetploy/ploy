import lint from "../../eslint.config.mjs";

/** @type {import("eslint").Linter.Config[]} */
export default [
	...lint,
	{
		files: ["test/**/*.ts"],
		languageOptions: { parserOptions: { project: "./test/tsconfig.json" } },
	},
];
