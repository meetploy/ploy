import type { Ploy } from "@meetploy/types";

export default {
	fetch() {
		return new Response("Hello from your Ploy Worker!");
	},
} satisfies Ploy<PloyEnv>;
