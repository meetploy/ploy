import type { Ploy } from "@meetploy/types";

export default {
	fetch() {
		return new Response("hi!");
	},
} satisfies Ploy<PloyEnv>;
