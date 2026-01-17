import { id } from "@steebchen/id";

import type { Ploy } from "@meetploy/types";

export default {
	fetch() {
		return Response.json({
			message: "hello world",
			id: id(),
		});
	},
} satisfies Ploy<PloyEnv>;
