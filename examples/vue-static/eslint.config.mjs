import lint from "../../eslint.config.mjs";

/** @type {import("eslint").Linter.Config[]} */
export default [
	...lint,
	{ ignores: ["**/*.e2e.ts", "**/*.config.ts", "dist/**", "dist-server/**"] },
];
