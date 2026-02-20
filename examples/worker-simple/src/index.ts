import { id } from "@steebchen/id";

import type { Ploy } from "@meetploy/types";

export default {
	fetch() {
		// eslint-disable-next-line no-console
		console.log("PLOY_CONSOLE_TEST: handling request");
		return Response.json({
			message: "hello world",
			id: id(),
		});
	},
} satisfies Ploy<PloyEnv>;
