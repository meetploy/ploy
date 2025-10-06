// addEventListener("fetch", async event => {
// 	import { fetch } from "./a.js";
// });

// import { fetch } from "./a.js";

export default {
	async fetch(event) {
		// const obj = await import("./a.js");
		const obj = await import(".open-next/worker.js");
		return obj.default.fetch(event);
	},
};
