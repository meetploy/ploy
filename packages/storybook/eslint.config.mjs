import config from "@steebchen/eslint-config";
import { react } from "@abinnovision/eslint-config-react";

export default [
	...config,
	...react,
	{
		rules: {
			"no-console": "warn",
		},
	},
];
