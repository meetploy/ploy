import lint from "../../eslint.config.mjs";
import { react } from "@abinnovision/eslint-config-react";

/** @type {import("eslint").Linter.Config[]} */
export default [
	{ ignores: ["**/*.e2e.ts"] },
	...lint,
	...react,
	{
		rules: {
			"@eslint-react/hooks-extra/no-direct-set-state-in-use-effect": "off",
			"@eslint-react/naming-convention/use-state": "off",
		},
	},
];
