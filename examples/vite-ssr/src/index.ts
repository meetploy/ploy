import { render } from "./entry-server.js";

export default {
	fetch() {
		const html = render();
		return new Response(`<!DOCTYPE html>${html}`, {
			headers: {
				"content-type": "text/html;charset=UTF-8",
			},
		});
	},
};
