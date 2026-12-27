/** An app that uses what Ploy offers, one path for each. */
export const APP = `
const reply = (value) => Response.json(value);
export default {
	async fetch(request, env, ctx) {
		const url = new URL(request.url);
		if (url.pathname.startsWith("/missing")) return new Response("", { status: 404 });
		if (url.pathname.startsWith("/broken")) return new Response("", { status: 500 });
		if (url.pathname.startsWith("/throw")) throw new Error("the app failed");
		if (url.pathname.startsWith("/burn")) {
			let sum = 0;
			for (;;) sum += Math.sqrt(sum + 1);
		}
		switch (url.searchParams.get("use")) {
			case "service": {
				const response = await env.TARGET.fetch(new Request("https://target/called", request));
				return reply({ called: response.status });
			}
			case "queue":
				return reply(await env.QUEUE.send({ task: "fixture" }, { delaySeconds: 1 }));
			case "workflow":
				return reply(await env.FLOW.trigger({ order: "fixture" }));
			case "timer":
				await env.TIMER.set(crypto.randomUUID(), Date.now() + 500);
				return reply({ set: true });
			case "storage": {
				await env.DB.exec("create table if not exists item (id integer primary key, name text)");
				await env.DB.prepare("insert into item (name) values (?)").bind("fixture").run();
				const key = crypto.randomUUID();
				await env.STATE.set(key, "value");
				await env.STATE.put("short-" + key, "value", { expirationTtl: 60 });
				await env.CACHE.set("forever-" + key, "value");
				await env.CACHE.set(key, "value", { ttl: 3600 });
				await env.FILES.put(key, "content");
				const { results } = await env.DB.prepare("select * from item limit 1").all();
				return reply({ rows: results.length, state: await env.STATE.get(key), cached: await env.CACHE.get(key) });
			}
			case "ai":
				return reply(await env.AI.run("auto", { prompt: "fixture" }));
			case "log":
				console.log("a line of the app");
				console.error("an error of the app");
		}
		return reply({ ok: true });
	},
	async message() {
		console.log("a message arrived");
	},
	async timer() {
		console.log("a timer fired");
	},
	async scheduled() {
		console.log("a cron ran");
	},
	workflows: {
		flow: {
			handler: async ({ step }) => {
				await step.run("first", () => ({ done: true }));
				await step.sleep(1500);
				await step.run("second", () => ({ done: true }));
				return { done: true };
			},
		},
	},
};`;
