import type { Env } from "./env.js";
import type { Ploy } from "@meetploy/types";

export default {
	fetch() {
		return new Response("hi!");
	},
} satisfies Ploy<Env>;
