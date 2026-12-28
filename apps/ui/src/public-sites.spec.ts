import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { ChildProcess } from "node:child_process";
import type { AddressInfo } from "node:net";

/**
 * Starts the production builds of meetploy.com and docs.meetploy.com and reads
 * them the way a crawler or an agent does: over HTTP and without JavaScript.
 * Needs `pnpm build`; without it the checks are skipped, except in CI.
 */

const UI = "https://meetploy.com";
const DOCS = "https://docs.meetploy.com";
const SOURCE_REPOSITORY = "github.com/meetploy/ploy";
const GUIDE_PATH = /^\/(deploy|use-cases|learn)(\/|$)/;
const AGENT_FILES = [
	`${UI}/llms.txt`,
	`${UI}/pricing.md`,
	`${DOCS}/llms.txt`,
	`${DOCS}/agent-setup/prompt.md`,
	`${DOCS}/.well-known/agent-skills/ploy/SKILL.md`,
];

const appsDir = join(import.meta.dirname, "../..");
const serverPath = (app: string) =>
	join(appsDir, app, ".next/standalone/apps", app, "server.js");
const built = ["ui", "docs"].every((app) => existsSync(serverPath(app)));

interface Page {
	url: string;
	path: string;
	status: number;
	html: string;
	text: string;
}

const servers: ChildProcess[] = [];
const origins = new Map<string, string>();
const pages: Page[] = [];

async function freePort() {
	const server = createServer();
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const { port } = server.address() as AddressInfo;
	await new Promise((resolve) => server.close(resolve));
	return port;
}

async function start(app: string, publicOrigin: string) {
	const port = await freePort();
	const path = serverPath(app);
	servers.push(
		spawn(process.execPath, [path], {
			cwd: join(path, ".."),
			env: {
				PATH: process.env.PATH,
				NODE_ENV: "production",
				HOSTNAME: "127.0.0.1",
				PORT: String(port),
			},
			stdio: "ignore",
		}),
	);
	const origin = `http://127.0.0.1:${String(port)}`;
	origins.set(publicOrigin, origin);

	for (let attempt = 0; attempt < 100; attempt++) {
		const ready = await fetch(`${origin}/robots.txt`).then(
			(response) => response.ok,
			() => false,
		);
		if (ready) {
			return;
		}
		await new Promise((resolve) => setTimeout(resolve, 200));
	}
	throw new Error(`The ${app} server did not start`);
}

/** Requests a public URL from the local server that stands in for its host. */
function get(url: string) {
	const { origin, pathname, search } = new URL(url);
	const local = origins.get(origin);
	if (!local) {
		throw new Error(`${url} is not on one of our sites`);
	}
	return fetch(`${local}${pathname}${search}`, { redirect: "manual" });
}

async function mapConcurrently<T, R>(
	items: T[],
	run: (item: T) => Promise<R>,
): Promise<R[]> {
	const results: R[] = [];
	let next = 0;
	await Promise.all(
		Array.from({ length: 8 }, async () => {
			while (next < items.length) {
				const index = next++;
				results[index] = await run(items[index]);
			}
		}),
	);
	return results;
}

const ENTITIES: Record<string, string> = {
	amp: "&",
	lt: "<",
	gt: ">",
	quot: '"',
	nbsp: " ",
};

function decode(html: string) {
	return html
		.replace(/&#x([0-9a-f]+);/gi, (_, code: string) =>
			String.fromCodePoint(parseInt(code, 16)),
		)
		.replace(/&#(\d+);/g, (_, code: string) =>
			String.fromCodePoint(Number(code)),
		)
		.replace(/&(\w+);/g, (match, name: string) => ENTITIES[name] ?? match);
}

const squash = (text: string) => text.replace(/\s+/g, "");

function visibleText(html: string) {
	return squash(
		decode(
			html
				.replace(/<head>[\s\S]*?<\/head>/, "")
				.replace(/<(script|style)\b[\s\S]*?<\/\1>/g, "")
				.replace(/<!--[\s\S]*?-->/g, "")
				.replace(/<[^>]+>/g, ""),
		),
	);
}

function attribute(tag: string, name: string) {
	const value = new RegExp(`\\s${name}="([^"]*)"`).exec(tag)?.[1];
	return value === undefined ? undefined : decode(value);
}

function tags(html: string, name: string) {
	return html.match(new RegExp(`<${name}\\s[^>]*>`, "g")) ?? [];
}

function linkTags(page: Page, rel: string) {
	return tags(page.html, "link").filter((tag) => attribute(tag, "rel") === rel);
}

function title(page: Page) {
	return decode(/<title>([^<]*)<\/title>/.exec(page.html)?.[1] ?? "");
}

function description(page: Page) {
	const tag = tags(page.html, "meta").find(
		(meta) => attribute(meta, "name") === "description",
	);
	return (tag && attribute(tag, "content")) ?? "";
}

function markdownUrl(page: Page) {
	const tag = linkTags(page, "alternate").find(
		(link) => attribute(link, "type") === "text/markdown",
	);
	return tag && attribute(tag, "href");
}

function structuredData(page: Page) {
	return [
		...page.html.matchAll(
			/<script[^>]*type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/g,
		),
	].map((match) => JSON.parse(match[1] ?? "") as Record<string, unknown>);
}

function duplicates(value: (page: Page) => string) {
	const seen = new Map<string, string[]>();
	for (const page of pages) {
		const key = value(page);
		seen.set(key, [...(seen.get(key) ?? []), page.url]);
	}
	return [...seen].filter(([, urls]) => urls.length > 1);
}

/** URLs of every page for which the check does not hold, with what was found. */
function failing(check: (page: Page) => unknown) {
	return pages.flatMap((page) => {
		const problem = check(page);
		return problem ? [[page.url, problem]] : [];
	});
}

async function unanswered(urls: Iterable<string>) {
	const results = await mapConcurrently([...new Set(urls)], async (url) => {
		const { status } = await get(url);
		return status < 400 ? null : `${String(status)} ${url}`;
	});
	return results.filter((result) => result !== null);
}

const isOurs = (url: string) => [UI, DOCS].includes(new URL(url).origin);

beforeAll(async () => {
	if (!built) {
		return;
	}
	await Promise.all([start("ui", UI), start("docs", DOCS)]);

	const sitemaps = await Promise.all(
		[UI, DOCS].map(
			async (origin) => await (await get(`${origin}/sitemap.xml`)).text(),
		),
	);
	const urls = sitemaps.flatMap((xml) =>
		[...xml.matchAll(/<loc>([^<]+)<\/loc>/g)].map((match) =>
			decode(match[1] ?? ""),
		),
	);
	pages.push(
		...(await mapConcurrently(urls, async (url) => {
			const response = await get(url);
			const html = await response.text();
			return {
				url,
				path: new URL(url).pathname,
				status: response.status,
				html,
				text: visibleText(html),
			};
		})),
	);
}, 120_000);

afterAll(() => {
	for (const server of servers) {
		server.kill();
	}
});

describe.skipIf(!built && !process.env.CI)("public sites", () => {
	it("lists pages of both sites, and every one answers 200", () => {
		for (const origin of [UI, DOCS]) {
			expect(
				pages.filter(({ url }) => url.startsWith(origin)).length,
			).toBeGreaterThan(50);
		}
		expect(failing((page) => page.status !== 200 && page.status)).toEqual([]);
	});

	it("gives every page one canonical link, to itself", () => {
		expect(
			failing((page) => {
				const links = linkTags(page, "canonical").map((tag) =>
					new URL(attribute(tag, "href") ?? "", page.url).toString(),
				);
				const self = new URL(page.url).toString();
				return (links.length !== 1 || links[0] !== self) && links;
			}),
		).toEqual([]);
	});

	it("gives every page one h1 and does not ask to stay out of the index", () => {
		expect(
			failing((page) => {
				const headings = tags(page.html, "h1").length;
				return headings !== 1 && headings;
			}),
		).toEqual([]);
		expect(
			failing((page) =>
				tags(page.html, "meta").some(
					(tag) =>
						attribute(tag, "name") === "robots" &&
						attribute(tag, "content")?.includes("noindex"),
				),
			),
		).toEqual([]);
	});

	it("gives every page its own title and description of sensible length", () => {
		expect(duplicates(title)).toEqual([]);
		expect(duplicates(description)).toEqual([]);
		expect(
			failing((page) => {
				const { length } = title(page);
				return (length < 10 || length > 90) && title(page);
			}),
		).toEqual([]);
		expect(
			failing((page) => {
				const { length } = description(page);
				return (length < 50 || length > 300) && description(page);
			}),
		).toEqual([]);
	});

	it("keeps titles and descriptions of guides and docs within what search shows", () => {
		const strict = (page: Page) =>
			page.url.startsWith(DOCS) || GUIDE_PATH.test(page.path);
		expect(
			failing((page) => strict(page) && title(page).length > 70 && title(page)),
		).toEqual([]);
		expect(
			failing(
				(page) =>
					strict(page) &&
					(description(page).length < 70 || description(page).length > 165) &&
					description(page),
			),
		).toEqual([]);
	});

	it("serves the markdown version that a page links to", async () => {
		const expected =
			/^\/(features|compare|alternatives|blog|deploy|use-cases|learn)\/./;
		expect(
			failing(
				(page) =>
					(page.url.startsWith(DOCS) || expected.test(page.path)) &&
					!markdownUrl(page) &&
					"no link",
			),
		).toEqual([]);

		const results = await mapConcurrently(pages, async (page) => {
			const url = markdownUrl(page);
			if (!url) {
				return null;
			}
			const response = await get(url);
			const body = await response.text();
			return response.status === 200 &&
				response.headers.get("content-type")?.startsWith("text/markdown") &&
				body.startsWith("# ")
				? null
				: `${String(response.status)} ${url}`;
		});
		expect(results.filter((result) => result !== null)).toEqual([]);
	});

	it("answers in the HTML itself, without JavaScript", () => {
		expect(failing((page) => page.text.length < 400 && page.text)).toEqual([]);
	});

	it("emits structured data that parses and matches the visible text", () => {
		interface Question {
			name: string;
			acceptedAnswer: { text: string };
		}
		expect(
			failing((page) => {
				const missing = structuredData(page)
					.filter((data) => data["@type"] === "FAQPage")
					.flatMap((data) => data.mainEntity as Question[])
					.flatMap((item) => [item.name, item.acceptedAnswer.text])
					.filter((text) => !page.text.includes(squash(text)));
				return missing.length > 0 && missing;
			}),
		).toEqual([]);
	});

	it("has no dead link between pages", async () => {
		const links = pages.flatMap((page) =>
			tags(page.html, "a")
				.map((tag) => attribute(tag, "href") ?? "")
				.filter((href) => /^(\/|https?:)/.test(href))
				.map((href) => new URL(href, page.url).toString())
				.filter(isOurs),
		);
		expect(await unanswered(links.map((url) => url.split("#")[0]))).toEqual([]);

		const ids = new Map(pages.map((page) => [page.url, page.html]));
		const missing = links.filter((url) => {
			const [path = "", anchor] = url.split("#");
			const html = ids.get(path) ?? ids.get(path.replace(/\/$/, ""));
			return anchor && html && !html.includes(`id="${anchor}"`);
		});
		expect([...new Set(missing)]).toEqual([]);
	});

	it("has no dead link in the files agents read", async () => {
		const files = [
			...AGENT_FILES,
			...pages.flatMap((page) => markdownUrl(page) ?? []),
		];
		const bodies = await mapConcurrently(files, async (url) => {
			const response = await get(url);
			expect(response.status, url).toBe(200);
			return await response.text();
		});
		const links = bodies.flatMap((body) =>
			(body.match(/https:\/\/(docs\.)?meetploy\.com[^\s)"'`<>\]]*/g) ?? []).map(
				(url) => url.replace(/[.,:;]+$/, "").split("#")[0] ?? "",
			),
		);
		expect(links.length).toBeGreaterThan(200);
		expect(await unanswered(links)).toEqual([]);
	});

	it("does not send readers of the guides or agents to the private repository", async () => {
		expect(
			failing(
				(page) =>
					GUIDE_PATH.test(page.path) &&
					tags(page.html, "a").some((tag) => tag.includes(SOURCE_REPOSITORY)),
			),
		).toEqual([]);
		for (const url of AGENT_FILES) {
			expect(await (await get(url)).text(), url).not.toContain(
				SOURCE_REPOSITORY,
			);
		}
	});

	it("creates the repository before the first commit of a new project", async () => {
		const files = [
			...AGENT_FILES,
			...pages.flatMap((page) =>
				GUIDE_PATH.test(page.path) ? (markdownUrl(page) ?? []) : [],
			),
		];
		const results = await mapConcurrently(files, async (url) => {
			const text = await (await get(url)).text();
			const commits = text.match(/^.*git add -A.*$/gm) ?? [];
			const complete =
				commits.every((line) => line.includes("git init -b main && ")) &&
				text.includes("not a git repository of its own yet") &&
				text.includes("only a preview");
			return { url, commits: commits.length, complete };
		});
		const deploying = results.filter(({ commits }) => commits > 0);
		expect(deploying.length).toBeGreaterThan(5);
		expect(
			deploying.filter(({ complete }) => !complete).map(({ url }) => url),
		).toEqual([]);
	});

	it("never prices the AI gateway without a word on model usage", async () => {
		const files = await mapConcurrently(AGENT_FILES, async (url) => ({
			url,
			text: squash(await (await get(url)).text()),
		}));
		const contents = pages
			.filter(({ url }) => url.startsWith(UI))
			.map(({ url, html }) => ({
				url,
				text: visibleText(/<main[\s>][\s\S]*<\/main>/.exec(html)?.[0] ?? html),
			}));
		expect(
			[...contents, ...files].flatMap(({ url, text }) =>
				/AIgateway/i.test(text) &&
				text.includes("$10") &&
				!text.includes("Apriceformodelusageisnotpublishedyet")
					? [url]
					: [],
			),
		).toEqual([]);
	});

	it("publishes a skill index whose digest matches the skill", async () => {
		const index = (await (
			await get(`${DOCS}/.well-known/agent-skills/index.json`)
		).json()) as { skills: { url: string; digest: string }[] };
		expect(index.skills.length).toBeGreaterThan(0);
		for (const skill of index.skills) {
			const response = await get(new URL(skill.url, DOCS).toString());
			const digest = createHash("sha256")
				.update(await response.text())
				.digest("hex");
			expect(skill.digest).toBe(`sha256:${digest}`);
		}
	});
});
