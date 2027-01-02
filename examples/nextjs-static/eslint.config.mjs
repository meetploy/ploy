import lint from "../../eslint.config.mjs";

/** @type {import("eslint").Linter.Config[]} */
export default [
	...lint,
	{ ignores: [".next/**", "out/**", "next-env.d.ts", "**/*.e2e.ts"] },
];
