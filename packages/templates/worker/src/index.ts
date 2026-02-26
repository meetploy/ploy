export default {
	fetch() {
		return new Response("Hello from your Ploy Worker!");
	},
} satisfies Ploy;
