import { expect } from "vitest";

import {
	deploymentIndexKey,
	memberKey,
	resolveNextjsCacheLimits,
} from "../../../apps/broker/src/routes/nextjs-cache-scripts.js";
import { createNextjsCacheRedis } from "../../../apps/broker/src/routes/nextjs-cache.js";

/** Few seconds, so the time-based tests wait for a real window. */
export const ISR_WINDOW_SECONDS = 4;
export const REVALIDATE_SECRET = "e2e-nextjs-isr-secret";

export const isrEnvironment = {
	ISR_REVALIDATE_SECONDS: String(ISR_WINDOW_SECONDS),
	REVALIDATE_SECRET,
};

export interface Page {
	status: number;
	deploymentId: string | null;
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
		deploymentId: response.headers.get("x-ploy-deployment-id"),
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

interface Deployment {
	projectId: string;
	deploymentId: string;
}

/**
 * Renders pages and waits until the cache holds them. A page is stored after
 * its response, and a request that comes before that renders it again and
 * replaces the entry. So a test must look for the entry itself: asking for the
 * page until it is a hit can end with another render than the first one.
 */
export async function connectPageRenderer() {
	const redis = createNextjsCacheRedis(resolveNextjsCacheLimits());
	await redis.connect();

	async function isStored(
		{ projectId, deploymentId }: Deployment,
		nonce: string,
	): Promise<boolean> {
		const members = await redis.zrange(
			deploymentIndexKey(projectId, deploymentId),
			0,
			-1,
		);
		if (members.length === 0) {
			return false;
		}
		const entries = await redis.mget(
			members.map((member) => memberKey(projectId, member)),
		);
		return entries.some((entry) => {
			// Cached data can hold the same nonce, but only a page has HTML.
			const { value } = JSON.parse(entry ?? "{}") as {
				value?: { html?: string };
			};
			return value?.html?.includes(nonce) ?? false;
		});
	}

	return {
		/** Requests a page that must not be cached yet, exactly once. */
		async render(
			url: string,
			deployment: Deployment,
			init: RequestInit = {},
		): Promise<Page> {
			const page = await getPage(url, init);
			expect(page.status, url).toBe(200);
			expect(page.ploy, url).toBe("miss");
			const nonce = page.nonce ?? expect.fail(`No nonce on ${url}`);
			await expect
				.poll(async () => await isStored(deployment, nonce), {
					message: `${url} is stored with nonce ${nonce}`,
					timeout: 10_000,
				})
				.toBe(true);
			return page;
		},
		close: () => redis.disconnect(),
	};
}

export type PageRenderer = Awaited<ReturnType<typeof connectPageRenderer>>;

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

/** Replaces the model list the cron in worker/index.ts watches. */
export async function setModels(baseUrl: string, models: string) {
	const response = await fetch(`${baseUrl}/api/models`, {
		method: "PUT",
		headers: { "x-revalidate-secret": REVALIDATE_SECRET },
		body: models,
	});
	expect(response.status).toBe(200);
	expect(await response.json()).toEqual({ updated: true });
}

/**
 * Delivers a cron tick to the deployment behind `baseUrl` through the
 * handler's private ingress, the way the platform does (and the way
 * examples/nextjs-cron's e2e does).
 */
export async function triggerCron(baseUrl: string) {
	const response = await fetch("http://localhost:8081/_ploy/cron/trigger", {
		method: "POST",
		headers: {
			"X-Ploy-Cron-Trigger": "true",
			"X-Ploy-Cron-Name": "REFRESH_PRICES",
			"X-Ploy-Cron-Expression": "* * * * *",
			"X-Ploy-Cron-Scheduled-Time": String(Date.now()),
			"X-Ploy-Host": new URL(baseUrl).hostname,
		},
	});
	expect(response.headers.get("content-type")).toContain("application/json");
	expect(await response.json()).toEqual({ success: true, noRetry: false });
	expect(response.status).toBe(200);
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
