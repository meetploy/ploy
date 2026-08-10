import lint from "../../eslint.config.mjs";

/** @type {import("eslint").Linter.Config[]} */
export default [
	...lint,
	// egress-proxy.cjs is a plain-CommonJS container runtime, not part of the
	// TypeScript project; prettier still formats it.
	{ ignores: ["**/*.cjs", "dist"] },
];
