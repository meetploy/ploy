export default {
	async fetch(event) {
		return new Response(`Hello ${event.headers.get("user-agent")}`);
	},
};
