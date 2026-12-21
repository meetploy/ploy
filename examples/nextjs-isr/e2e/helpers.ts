import { createServer, type Server, type Socket, connect } from "node:net";

import { expect } from "vitest";

/** Few seconds, so the time-based tests wait for a real window. */
export const ISR_WINDOW_SECONDS = 4;
export const REVALIDATE_SECRET = "e2e-nextjs-isr-secret";

export const isrEnvironment = {
	ISR_REVALIDATE_SECONDS: String(ISR_WINDOW_SECONDS),
	REVALIDATE_SECRET,
};

export interface Page {
	status: number;
	ploy: string | null;
	next: string | null;
	opennext: string | null;
	age: number | null;
	contentType: string | null;
	nonce: string | undefined;
	body: string;
}

export async function getPage(
	url: string,
	init: RequestInit = {},
): Promise<Page> {
	const response = await fetch(url, {
		...init,
		signal: AbortSignal.timeout(30_000),
	});
	const body = await response.text();
	const age = response.headers.get("age");
	return {
		status: response.status,
		ploy: response.headers.get("x-ploy-cache"),
		next: response.headers.get("x-nextjs-cache"),
		opennext: response.headers.get("x-opennext-cache"),
		age: age === null ? null : Number(age),
		contentType: response.headers.get("content-type"),
		nonce:
			/id="nonce">([0-9a-f-]{36})</.exec(body)?.[1] ??
			/"nonce":"([0-9a-f-]{36})"/.exec(body)?.[1] ??
			/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/.exec(
				body,
			)?.[1],
		body,
	};
}

export async function waitForPage(
	url: string,
	done: (page: Page) => boolean,
	timeoutMs = 30_000,
	init: RequestInit = {},
): Promise<Page> {
	const deadline = Date.now() + timeoutMs;
	let page = await getPage(url, init);
	while (!done(page) && Date.now() < deadline) {
		await sleep(250);
		page = await getPage(url, init);
	}
	return page;
}

export function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function revalidatePrices(
	baseUrl: string,
	secret = REVALIDATE_SECRET,
	tag?: string,
) {
	const query = tag === undefined ? "" : `?tag=${encodeURIComponent(tag)}`;
	return await fetch(`${baseUrl}/api/revalidate${query}`, {
		method: "POST",
		headers: { "x-revalidate-secret": secret },
	});
}

/**
 * Submits the /actions form the way a browser without JavaScript does: a
 * multipart POST carrying the server action's id field.
 */
export async function revalidatePricesWithAction(
	baseUrl: string,
	secret = REVALIDATE_SECRET,
) {
	const page = await fetch(`${baseUrl}/actions`);
	const html = await page.text();
	const actionField = /name="(\$ACTION_ID_[^"]+)"/.exec(html)?.[1];
	if (!actionField) {
		throw new Error(`No server action on /actions: ${html.slice(0, 500)}`);
	}
	const form = new FormData();
	form.set(actionField, "");
	form.set("secret", secret);
	return await fetch(`${baseUrl}/actions`, {
		method: "POST",
		body: form,
		redirect: "manual",
		signal: AbortSignal.timeout(30_000),
	});
}

/** Expects a cached page: hit with a numeric age, or the given state. */
export function expectCached(page: Page, state: "hit" | "stale" = "hit") {
	expect(page.status).toBe(200);
	expect(page.ploy).toBe(state);
	expect(page.age).not.toBeNull();
	expect(Number.isInteger(page.age)).toBe(true);
	expect(page.age).toBeGreaterThanOrEqual(0);
}

/**
 * A TCP proxy in front of Redis, so a test can take Redis away from the
 * broker (and only the broker) without touching the shared Redis itself.
 */
export async function startRedisProxy(targetPort: number) {
	const sockets = new Set<Socket>();
	const server: Server = createServer((client) => {
		const upstream = connect(targetPort, "127.0.0.1");
		sockets.add(client);
		sockets.add(upstream);
		client.pipe(upstream).pipe(client);
		const close = () => {
			client.destroy();
			upstream.destroy();
			sockets.delete(client);
			sockets.delete(upstream);
		};
		client.on("error", close);
		upstream.on("error", close);
		client.on("close", close);
		upstream.on("close", close);
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const address = server.address();
	if (address === null || typeof address === "string") {
		throw new Error("No proxy port");
	}
	return {
		port: address.port,
		async stop() {
			await new Promise<void>((resolve) => {
				server.close(() => resolve());
				for (const socket of sockets) {
					socket.destroy();
				}
				sockets.clear();
			});
		},
	};
}
