import lint from "../../eslint.config.mjs";

/** @type {import("eslint").Linter.Config[]} */
export default [
	...lint,
	{
		ignores: ["**/v1.ts"],
	},
	{
		rules: {
			"no-console": "off",
		},
	},
];
