import lint from "../../eslint.config.mjs";

/** @type {import("eslint").Linter.Config[]} */
export default [
	...lint,
	{
		ignores: [
			"**/*.e2e.ts",
			"**/*.e2e-helper.ts",
			"env.d.ts",
			".ploy/**",
			".turbo/**",
			"dist/**",
		],
	},
];
