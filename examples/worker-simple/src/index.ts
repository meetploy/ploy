import type { Ploy } from "@meetploy/types";

import type { Env } from "../env.js";

export default {
	fetch() {
		return new Response("hi!");
	},
} satisfies Ploy<Env>;
