import lint from "../../eslint.config.mjs";
import { react } from "@abinnovision/eslint-config-react";

export default [
	...lint,
	...react,
	{
		rules: {
			"no-console": "warn",
		},
	},
	{
		ignores: [".storybook/**"],
	},
];
