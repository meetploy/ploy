import { id } from "@steebchen/id";

export default {
	fetch() {
		// eslint-disable-next-line no-console
		console.debug("PLOY_WORKER_DEBUG_TEST", { route: "/" });
		// eslint-disable-next-line no-console
		console.log("PLOY_CONSOLE_TEST: handling request");
		return Response.json({
			message: "hello world",
			id: id(),
		});
	},
} satisfies Ploy;
