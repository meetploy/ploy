import lint from "../../eslint.config.mjs";
import { react } from "@abinnovision/eslint-config-react";

export default [
	...lint,
	...react,
	{
		rules: {
			"@eslint-react/no-array-index-key": "off",
			"@eslint-react/no-unnecessary-use-callback": "off",
			"@eslint-react/prefer-use-state-lazy-initialization": "off",
			"react-hooks/exhaustive-deps": "off",
			"no-console": "off",
		},
	},
	{
		ignores: [".storybook/**"],
	},
];
