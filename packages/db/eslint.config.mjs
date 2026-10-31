import lint from "../../eslint.config.mjs";

/** @type {import("eslint").Linter.Config[]} */
export default [
	...lint,
	{
		ignores: ["drizzle.config.ts"],
	},
	{
		files: ["test/**/*.ts"],
		languageOptions: {
			parserOptions: {
				project: "./tsconfig.test.json",
				tsconfigRootDir: import.meta.dirname,
			},
		},
	},
];
