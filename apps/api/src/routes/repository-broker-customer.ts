import { Webhooks } from "@octokit/webhooks";
import { getCookie, setCookie } from "hono/cookie";
import { html } from "hono/html";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import { customerApp } from "@/services/repository-broker-customer-app.js";
import {
	approveCustomerRepository,
	claimCustomerLink,
	customerAppWebhook,
	customerSelection,
	finishGitHubSignIn,
	openCustomerLink,
	startGitHubSignIn,
} from "@/services/repository-broker-customer.js";
import { brokerIssuer } from "@/services/repository-broker.js";

import type { ServerTypes } from "@/vars.js";
import type { OpenAPIHono } from "@hono/zod-openapi";
import type { Context } from "hono";
import type { HtmlEscapedString } from "hono/utils/html";

type Content = HtmlEscapedString | Promise<HtmlEscapedString>;
const BROWSER_COOKIE = "__Host-ploy-customer-consent";
const secretValue = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const accountForm = z
	.object({ ticket: secretValue, email: z.string().min(3).max(320) })
	.strict();
const approveForm = z
	.object({
		repositoryId: z
			.string()
			.regex(/^[1-9][0-9]{0,15}$/)
			.transform(Number),
		confirmation: z.literal("ALLOW"),
	})
	.strict();
const signInForm = z.object({ github: z.literal("sign-in") }).strict();

/** The browser that claimed the link; a cookie of another consent does not count. */
function claimedBrowser(c: Context, consentId?: string) {
	const [id, browser] = (getCookie(c, BROWSER_COOKIE) ?? "").split(".");
	return z.string().uuid().safeParse(id).success &&
		secretValue.safeParse(browser).success &&
		(consentId === undefined || id === consentId)
		? { id, browser }
		: null;
}
async function page(
	c: Context,
	title: string,
	content: Content,
	status: 200 | 400 | 401 | 403 | 404 | 502 | 503 = 200,
	formTarget = "https://github.com",
) {
	c.header(
		"Content-Security-Policy",
		// Where a form redirects to counts as a form target: GitHub, or the
		// service's page after approving.
		`default-src 'none'; form-action 'self' ${formTarget}; frame-ancestors 'none'; base-uri 'none'`,
	);
	// "no-referrer" makes browsers send "Origin: null" with the form.
	c.header("Referrer-Policy", "same-origin");
	return await c.html(
		html`<!doctype html>
			<html lang="en">
				<meta charset="utf-8" />
				<meta name="viewport" content="width=device-width" />
				<title>${title}</title>
				<h1>${title}</h1>
				${content}
			</html>`,
		status,
	);
}
async function failure(c: Context, error: unknown) {
	const known = error instanceof HTTPException;
	const status = known ? error.status : 502;
	return await page(
		c,
		"Repository not connected",
		html`<p>
			${known ? error.message : "Something went wrong. Reload to try again."}
		</p>`,
		status === 400 ||
			status === 401 ||
			status === 403 ||
			status === 404 ||
			status === 503
			? status
			: 502,
	);
}
const signInButton = (label: string) =>
	html`<form method="post">
		<input type="hidden" name="github" value="sign-in" /><button type="submit">
			${label}
		</button>
	</form>`;

/** Against being talked into connecting a repository to somebody else's account. */
const ownAccountOnly = (app: string, account: string) =>
	html`<p>
			The ${app} account <strong>${account}</strong> gets access to the
			repository you choose.
		</p>
		<p>
			Only continue if this is your own account and you just started this in the
			${app} app yourself. Nobody should ever ask you for this in a message, not
			even ${app}. If somebody did, close this page: they would get access to
			your code.
		</p>`;

async function consentPage(c: Context, id: string) {
	const claimed = claimedBrowser(c, id);
	if (!claimed) {
		const ticket = secretValue.safeParse(c.req.query("ticket"));
		if (!ticket.success) {
			throw new HTTPException(403, {
				message:
					"Continue in the browser you started in, or start again in the app.",
			});
		}
		const { app, c: consent } = await openCustomerLink(id, ticket.data);
		const [name = "", domain = ""] = (consent.accountEmail ?? "").split("@");
		// Only hinted at, so it has to be known: whoever follows a link that someone
		// else created enters their own address and is stopped.
		return await page(
			c,
			`Connect GitHub to ${app.name}`,
			html`${ownAccountOnly(
					app.name,
					`${name.slice(0, 1)}…@${domain.slice(0, 1)}…`,
				)}
				<form method="post">
					<input type="hidden" name="ticket" value="${ticket.data}" />
					<label
						>Email address of your ${app.name} account
						<input type="email" name="email" autocomplete="email" required />
					</label>
					<button type="submit">Continue with GitHub</button>
				</form>`,
		);
	}
	const {
		app,
		c: consent,
		github,
	} = await customerSelection(id, claimed.browser);
	const account = html`<p>
		${app.name} account: <strong>${consent.accountEmail}</strong>
	</p>`;
	if (!github) {
		return await page(
			c,
			`Connect GitHub to ${app.name}`,
			html`${account}
				<p>GitHub is not connected yet.</p>
				${signInButton("Continue with GitHub")}`,
		);
	}
	const publish = consent.permissions.includes("publish");
	const install = html`<h2>Repository not listed?</h2>
		<p>
			<a
				href="https://github.com/apps/${app.slug}/installations/new"
				target="_blank"
				rel="noopener noreferrer"
				>Install the ${app.name} GitHub App or add repositories to it</a
			>, then <a href="/repository-broker/consent/${id}">reload this page</a>.
			You can choose "Only select repositories".
			${publish
				? "Only repositories you can write to are listed."
				: ""}${github.truncated
				? " Not every repository fits in this list; select fewer repositories for the App on GitHub."
				: ""}
		</p>
		<p>This page works until ${consent.expiresAt.toISOString()}.</p>`;
	return await page(
		c,
		`Connect a repository to ${app.name}`,
		html`${account}
			<p>GitHub user: <strong>${github.login}</strong></p>
			${signInButton("Use another GitHub user")}
			${github.repositories.length === 0
				? html`<p>No repository available yet.</p>`
				: html`<form method="post">
						<label
							>Repository
							<select name="repositoryId" required>
								${github.repositories.map(
									(r) =>
										html`<option value="${r.id}">
											${r.fullName}${r.private ? " (private)" : ""}
										</option>`,
								)}
							</select></label
						>
						<p>
							${app.name} will be able to read this
							repository${publish
								? ", push branches and open pull requests"
								: ""}
							until ${consent.grantExpiresAt.toISOString()}. Uninstall the
							GitHub App to end this earlier.
						</p>
						<p>
							Nothing is connected yet after this: ${app.name} asks you to
							confirm it, signed in to this account, within a few minutes.
						</p>
						${ownAccountOnly(app.name, consent.accountEmail ?? "")}
						<p>
							<label
								><input
									type="checkbox"
									name="confirmation"
									value="ALLOW"
									required
								/>This is my own ${app.name} account and I allow this.</label
							>
						</p>
						<button type="submit">Connect repository</button>
					</form>`}
			${install}`,
		200,
		`https://github.com ${new URL(app.confirmUrl).origin}`,
	);
}

/** GET of a consent link that belongs to a customer of the service project. */
export async function showCustomerConsent(c: Context, id: string) {
	try {
		return await consentPage(c, id);
	} catch (error) {
		return await failure(c, error);
	}
}
async function submit(c: Context, id: string) {
	if (c.req.header("origin") !== brokerIssuer()) {
		throw new HTTPException(403, { message: "Same-origin consent required" });
	}
	const form = await c.req.parseBody();
	const account = accountForm.safeParse(form);
	if (account.success) {
		const { browser, expiresAt } = await claimCustomerLink(
			id,
			account.data.ticket,
			account.data.email,
		);
		setCookie(c, BROWSER_COOKIE, `${id}.${browser}`, {
			path: "/",
			secure: true,
			httpOnly: true,
			// Lax: GitHub returns the browser with a top-level navigation.
			sameSite: "Lax",
			maxAge: Math.max(
				1,
				Math.floor((expiresAt.getTime() - Date.now()) / 1000),
			),
		});
		return c.redirect(await startGitHubSignIn(id, browser), 303);
	}
	const claimed = claimedBrowser(c, id);
	if (!claimed) {
		throw new HTTPException(403, {
			message:
				"Continue in the browser you started in, or start again in the app.",
		});
	}
	if (signInForm.safeParse(form).success) {
		return c.redirect(await startGitHubSignIn(id, claimed.browser), 303);
	}
	const approval = approveForm.safeParse(form);
	if (!approval.success) {
		throw new HTTPException(400, {
			message: "Choose a repository and allow access to it.",
		});
	}
	return c.redirect(
		await approveCustomerRepository(
			id,
			claimed.browser,
			approval.data.repositoryId,
		),
		303,
	);
}
export async function submitCustomerConsent(c: Context, id: string) {
	try {
		return await submit(c, id);
	} catch (error) {
		return await failure(c, error);
	}
}

/** Fixed browser and webhook endpoints of the projects' own GitHub Apps. */
export function registerCustomerAppRoutes(routes: OpenAPIHono<ServerTypes>) {
	routes.get("/customer/callback", async (c) => {
		try {
			const claimed = claimedBrowser(c);
			const state = secretValue.safeParse(c.req.query("state"));
			if (!claimed || !state.success) {
				throw new HTTPException(403, {
					message:
						"This GitHub sign-in does not belong to this browser. Start again in the app.",
				});
			}
			await finishGitHubSignIn(
				claimed.id,
				claimed.browser,
				state.data,
				c.req.query("code")?.slice(0, 512),
			);
			// Always our own page; nothing from the query decides where to go.
			return c.redirect(`/repository-broker/consent/${claimed.id}`, 303);
		} catch (error) {
			return await failure(c, error);
		}
	});
	routes.post("/customer/webhook/:projectId", async (c) => {
		const projectId = c.req.param("projectId");
		const app = customerApp(projectId);
		const signature = c.req.header("x-hub-signature-256");
		const event = c.req.header("x-github-event");
		if (!app || !signature || !event) {
			throw new HTTPException(404, { message: "Not found" });
		}
		const body = await c.req.text();
		if (
			!(await new Webhooks({ secret: app.webhookSecret })
				.verify(body, signature)
				.catch(() => false))
		) {
			throw new HTTPException(401, { message: "Invalid signature" });
		}
		await customerAppWebhook(projectId, event, JSON.parse(body));
		return c.json({ ok: true }, 200);
	});
}
