import type { Ploy } from "@meetploy/types";

interface Env {}

export default {
	fetch() {
		return new Response("hi!");
	},
} satisfies Ploy<Env>;
