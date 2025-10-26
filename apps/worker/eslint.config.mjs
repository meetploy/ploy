import lint from "../../eslint.config.mjs";

/** @type {import("eslint").Linter.Config[]} */
export default [
	...lint,
	{
		languageOptions: {
			parserOptions: {
				project: "./tsconfig.lint.json",
			},
		},
	},
];
