import {
	SIGNUP_EMAIL_RESTRICTION_MESSAGES,
	SIGNUP_IP_BLOCKED_MESSAGE,
} from "@meetploy/shared";

import { OAUTH_PROVIDERS } from "./oauth.js";
import { MIN_PASSWORD_LENGTH } from "./password.js";

import type { AuthProviderId, AuthSettings } from "./types.js";

export type HostedPageMode = "sign-in" | "sign-up";

export interface HostedPageOptions {
	mode: HostedPageMode;
	settings: AuthSettings;
	/** Shown in the heading, e.g. the project name. */
	appName: string;
	/** Validated destination after a successful sign-in. */
	redirectTo: string;
	/** `ploy_auth_error` code from a failed social sign-in. */
	error: string | null;
	nonce: string;
	/** Show "Forgot password?": password sign-in is on and email is configured. */
	passwordResetEnabled?: boolean;
	/** `ploy_auth_status` code, e.g. after a password reset. */
	status?: string | null;
	/** Offer "Email me a sign-in link": the setting is on and email is configured. */
	magicLinkEnabled?: boolean;
	/** Offer a sign-in code with a code entry step: on and email is configured. */
	emailCodeEnabled?: boolean;
	/** Render a Cloudflare Turnstile widget with this site key. */
	turnstileSiteKey?: string | null;
}

const TURNSTILE_ORIGIN = "https://challenges.cloudflare.com";

export interface PasswordPageOptions {
	appName: string;
	/** Validated destination after signing in again. */
	redirectTo: string;
	nonce: string;
}

const ERROR_MESSAGES: Record<string, string> = {
	access_denied: "Sign-in was cancelled.",
	email_not_verified: "Verify your email address before signing in.",
	invalid_token: "This link is invalid or has expired.",
	account_exists:
		"An account with this email already exists. Sign in with your existing method first.",
	signups_disabled: "Sign-ups are disabled for this app.",
	signup_blocked: "Sign-up is not allowed for this account.",
	...SIGNUP_EMAIL_RESTRICTION_MESSAGES,
	ip_blocked: SIGNUP_IP_BLOCKED_MESSAGE,
	signin_blocked: "Sign-in is not allowed for this account.",
	hook_failed: "Sign-in is temporarily unavailable. Please try again.",
	email_required: "The provider did not share a verified email address.",
	invalid_state: "Your sign-in attempt expired. Please try again.",
	provider_disabled: "This sign-in method is not available.",
	rate_limited: "Too many attempts. Please try again later.",
	invalid_origin: "This request did not come from this app.",
};

const STATUS_MESSAGES: Record<string, string> = {
	email_verified: "Your email address is verified. You can sign in now.",
	password_reset: "Your password was changed. Sign in with your new password.",
};

const ICONS: Record<AuthProviderId | "passkey" | "mail", string> = {
	google:
		'<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="#4285F4" d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92a5.06 5.06 0 0 1-2.2 3.32v2.77h3.57c2.08-1.92 3.27-4.74 3.27-8.1z"/><path fill="#34A853" d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84A11 11 0 0 0 12 23z"/><path fill="#FBBC05" d="M5.84 14.1A6.6 6.6 0 0 1 5.5 12c0-.73.13-1.44.34-2.1V7.06H2.18A11 11 0 0 0 1 12c0 1.78.43 3.45 1.18 4.94l3.66-2.84z"/><path fill="#EA4335" d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1A11 11 0 0 0 2.18 7.06l3.66 2.84c.87-2.6 3.3-4.52 6.16-4.52z"/></svg>',
	apple:
		'<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M16.37 12.7c-.02-2.32 1.9-3.44 1.98-3.49-1.08-1.58-2.76-1.8-3.36-1.82-1.43-.15-2.79.84-3.52.84-.72 0-1.84-.82-3.03-.8-1.56.02-3 .91-3.8 2.3-1.62 2.81-.41 6.97 1.17 9.25.77 1.12 1.69 2.37 2.9 2.33 1.16-.05 1.6-.75 3.01-.75 1.4 0 1.8.75 3.03.73 1.25-.02 2.04-1.14 2.8-2.26.88-1.3 1.25-2.55 1.27-2.62-.03-.01-2.43-.93-2.45-3.71zM14.06 5.88c.64-.78 1.07-1.85.95-2.92-.92.04-2.03.61-2.69 1.38-.59.68-1.11 1.77-.97 2.82 1.03.08 2.07-.52 2.71-1.28z"/></svg>',
	github:
		'<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M12 .5a11.5 11.5 0 0 0-3.64 22.41c.58.1.79-.25.79-.56v-2c-3.2.7-3.88-1.37-3.88-1.37-.52-1.33-1.28-1.69-1.28-1.69-1.05-.71.08-.7.08-.7 1.16.08 1.77 1.19 1.77 1.19 1.03 1.77 2.7 1.26 3.36.96.1-.75.4-1.26.73-1.55-2.55-.29-5.24-1.28-5.24-5.69 0-1.26.45-2.29 1.19-3.09-.12-.29-.52-1.46.11-3.05 0 0 .97-.31 3.17 1.18a11 11 0 0 1 5.77 0c2.2-1.49 3.17-1.18 3.17-1.18.63 1.59.23 2.76.11 3.05.74.8 1.19 1.83 1.19 3.09 0 4.42-2.7 5.39-5.26 5.68.41.36.78 1.06.78 2.14v3.17c0 .31.21.67.8.56A11.5 11.5 0 0 0 12 .5z"/></svg>',
	passkey:
		'<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 18v3c0 .6.4 1 1 1h4v-3h3v-3h2l1.4-1.4a6.5 6.5 0 1 0-4-4Z"/><circle cx="16.5" cy="7.5" r=".5" fill="currentColor"/></svg>',
	mail: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2" y="4" width="20" height="16" rx="2"/><path d="m22 7-8.97 5.7a1.94 1.94 0 0 1-2.06 0L2 7"/></svg>',
};

const CSS = `
:root{--primary:#2e2e2e;--primary-hover:#1a1a1a;--primary-fg:#fff;--bg:#f9fafb;--card:#fff;--fg:#111827;--muted:#6b7280;--label:#374151;--border:#e5e7eb;--input-border:#d1d5db;--hover:#f9fafb;--danger:#dc2626;--danger-bg:#fef2f2;--danger-border:#fecaca;color-scheme:light dark}
@media (prefers-color-scheme:dark){:root{--primary:#f9fafb;--primary-hover:#e5e7eb;--primary-fg:#111827;--bg:#111827;--card:#1f2937;--fg:#f9fafb;--muted:#9ca3af;--label:#d1d5db;--border:#374151;--input-border:#374151;--hover:#374151;--danger:#fca5a5;--danger-bg:rgba(220,38,38,.1);--danger-border:rgba(220,38,38,.3)}}
*,*::before,*::after{box-sizing:border-box}
body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:24px;background:var(--bg);color:var(--fg);font:14px/1.5 ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif}
main{width:100%;max-width:400px;background:var(--card);border:1px solid var(--border);border-radius:16px;padding:40px 32px;box-shadow:0 1px 3px rgba(0,0,0,.1)}
h1{font-size:20px;margin:0 0 8px;text-align:center}
.subtitle{color:var(--muted);margin:0 0 28px;text-align:center}
.methods{display:flex;flex-direction:column;gap:10px;margin-bottom:24px}
.alt{display:flex;align-items:center;justify-content:center;gap:8px;width:100%;padding:10px 16px;border:1px solid var(--border);border-radius:8px;background:var(--card);color:var(--label);font:inherit;font-weight:500;cursor:pointer}
.alt:hover:not(:disabled){background:var(--hover)}
.alt svg{width:16px;height:16px;flex-shrink:0}
.divider{display:flex;align-items:center;gap:12px;color:var(--muted);margin-bottom:24px}
.divider::before,.divider::after{content:"";flex:1;border-top:1px solid var(--border)}
form{display:flex;flex-direction:column;gap:16px}
label{display:block;font-weight:500;color:var(--label);margin-bottom:6px}
input{width:100%;padding:10px 12px;border:1px solid var(--input-border);border-radius:8px;background:var(--card);color:var(--fg);font:inherit}
input:focus{outline:none;border-color:var(--fg)}
.primary{width:100%;padding:10px 16px;border:none;border-radius:8px;background:var(--primary);color:var(--primary-fg);font:inherit;font-weight:500;overflow-wrap:anywhere;cursor:pointer;margin-top:8px}
.primary:hover:not(:disabled){background:var(--primary-hover)}
button:disabled{opacity:.6;cursor:not-allowed}
.error{color:var(--danger);background:var(--danger-bg);border:1px solid var(--danger-border);border-radius:8px;padding:8px 12px;margin-bottom:16px}
.notice{color:var(--fg);background:var(--hover);border:1px solid var(--border);border-radius:8px;padding:8px 12px;margin-bottom:16px}
[hidden]{display:none!important}
.row-link{display:block;text-align:right;margin-top:6px;font-size:13px;color:var(--muted);text-decoration:none}
.row-link:hover{color:var(--fg);text-decoration:underline}
.footer{margin:24px 0 0;text-align:center;color:var(--muted)}
.footer a{color:var(--fg);font-weight:500;text-decoration:none}
.footer a:hover{text-decoration:underline}
.branding{margin-top:24px;padding-top:20px;border-top:1px solid var(--border);text-align:center;color:var(--muted);font-size:13px}
`;

// Runs in the browser. Endpoints are resolved relative to the page, so the
// same page works at /_ploy/auth/sign-in and under the dev emulator.
const SCRIPT = `
const cfg = JSON.parse(document.getElementById("ploy-auth-config").textContent);
const base = new URL("./", location.href);
const errorBox = document.getElementById("error");
const noticeBox = document.getElementById("notice");
const resendButton = document.getElementById("resend");
const nameRow = document.getElementById("name-row");
const buttons = () => document.querySelectorAll("button");
function showError(message) { noticeBox.hidden = true; errorBox.textContent = message; errorBox.hidden = false; }
function showNotice(message) { errorBox.hidden = true; noticeBox.textContent = message; noticeBox.hidden = false; }
function setBusy(busy) { buttons().forEach((b) => { b.disabled = busy; }); }
const challenged = ["signup", "email/verify/request", "magic-link", "email-code"];
async function api(path, body) {
  // A Turnstile token is single-use: send it where one is checked, then renew it.
  const challenge = challenged.includes(path) ? document.querySelector('[name="cf-turnstile-response"]') : null;
  if (challenge && !challenge.value) throw new Error("Complete the verification challenge and try again.");
  if (challenge) body = { ...body, turnstileToken: challenge.value };
  let res;
  try {
    res = await fetch(new URL(path, base), {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  } finally {
    if (challenge && window.turnstile) window.turnstile.reset();
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) { const err = new Error(data.error || data.message || "Something went wrong"); err.code = data.code; throw err; }
  return data;
}
// When bound, the answer counts only for the form it was sent with: after an
// edit the page may be about another account.
async function run(action, done, bound) {
  const sentWith = formState();
  const outdated = () => bound && formState() !== sentWith;
  // The pause after "Not verified yet" must not enable the button of this run.
  clearTimeout(continuePause);
  errorBox.hidden = true;
  if (resendButton) resendButton.hidden = true;
  setBusy(true);
  try {
    const data = await action();
    if (outdated()) {
      setBusy(false);
      // A session that was started cannot be taken back, so say whose it is.
      if (data && data.user && !data.emailVerificationRequired) showNotice("You are now signed in as " + data.user.email + ". Reload this page to continue.");
    }
    else if (done) { setBusy(false); done(data); }
    else if (data && data.emailVerificationRequired) { setBusy(false); showNotice("Check your inbox: we sent you a link to verify your email address." + (waitingBox ? " If you open it on another device, come back here and select Continue." : "")); showWaiting(true); }
    else location.assign(cfg.redirectTo);
  } catch (err) {
    if (outdated()) { setBusy(false); return; }
    if (err && err.name !== "NotAllowedError") showError(err.message || String(err));
    if (err && err.code === "email_not_verified" && resendButton) resendButton.hidden = false;
    if (err && err.code === "name_required" && nameRow && nameRow.hidden) {
      const input = nameRow.querySelector("input");
      nameRow.hidden = false; input.disabled = false; input.focus();
      showError("Enter your name to create your account.");
    }
    setBusy(false);
  }
}
const dec = (s) => { const b = atob(s.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (s.length % 4)) % 4)); return Uint8Array.from(b, (c) => c.charCodeAt(0)).buffer; };
const enc = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\\+/g, "-").replace(/\\//g, "_").replace(/=+$/, "");
const creds = (list) => (list || []).map((c) => ({ ...c, id: dec(c.id) }));
function serialize(cred, extra) {
  return { id: cred.id, rawId: enc(cred.rawId), type: cred.type, authenticatorAttachment: cred.authenticatorAttachment || undefined, clientExtensionResults: cred.getClientExtensionResults(), response: { clientDataJSON: enc(cred.response.clientDataJSON), ...extra(cred.response) } };
}
async function passkeySignIn() {
  const { options } = await api("passkey/login/options", {});
  const cred = await navigator.credentials.get({ publicKey: { ...options, challenge: dec(options.challenge), allowCredentials: creds(options.allowCredentials) } });
  await api("passkey/login/verify", { response: serialize(cred, (r) => ({ authenticatorData: enc(r.authenticatorData), signature: enc(r.signature), userHandle: r.userHandle ? enc(r.userHandle) : undefined })) });
}
async function passkeySignUp(body) {
  const { options } = await api("passkey/register/options", body);
  const cred = await navigator.credentials.create({ publicKey: { ...options, challenge: dec(options.challenge), user: { ...options.user, id: dec(options.user.id) }, excludeCredentials: creds(options.excludeCredentials) } });
  await api("passkey/register/verify", { response: serialize(cred, (r) => ({ attestationObject: enc(r.attestationObject), transports: r.getTransports ? r.getTransports() : [] })) });
}
function signUpBody(form) {
  const data = new FormData(form);
  const body = { email: String(data.get("email") || "") };
  if (data.has("name")) body.metadata = { name: String(data.get("name")) };
  return body;
}
document.querySelectorAll("[data-provider]").forEach((button) => {
  button.addEventListener("click", () => {
    const back = new URL(location.href);
    back.searchParams.delete("ploy_auth_error");
    location.assign(new URL("oauth/" + button.dataset.provider + "?redirectTo=" + encodeURIComponent(back.href), base));
  });
});
const passkeyButton = document.getElementById("passkey");
const form = document.getElementById("form");
const field = (name) => String(new FormData(form).get(name) || "");
const formState = () => form ? JSON.stringify([field("email"), field("password")]) : "";
if (passkeyButton && cfg.mode === "sign-in") passkeyButton.addEventListener("click", () => run(passkeySignIn));
const validWithoutPassword = () => [...form.querySelectorAll("input")].filter((i) => i.name !== "password").every((i) => i.reportValidity());
if (passkeyButton && cfg.mode === "sign-up") passkeyButton.addEventListener("click", () => { if (validWithoutPassword()) run(() => passkeySignUp(signUpBody(form))); });
const codeForm = document.getElementById("code-form");
const methodsBox = document.getElementById("methods");
const dividerBox = document.getElementById("divider");
let codeEmail = "";
function showCodeStep(show) {
  form.hidden = show; codeForm.hidden = !show;
  if (methodsBox) methodsBox.hidden = show;
  if (dividerBox) dividerBox.hidden = show;
}
// After a sign-up that has to verify its address: the link signs in where it is
// opened. If that is another device, Continue signs in here with the password
// that is still in the form. The page asks nothing by itself.
const waitingBox = document.getElementById("waiting");
const continueButton = document.getElementById("continue");
let continuePause;
function showWaiting(show) {
  if (!waitingBox) return;
  form.hidden = show; waitingBox.hidden = !show;
  if (methodsBox) methodsBox.hidden = show;
  if (dividerBox) dividerBox.hidden = show;
}
async function signedInUser() {
  const res = await fetch(new URL("me", base), { credentials: "same-origin" });
  if (res.status === 401) return null;
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.user) throw new Error(data.error || "Something went wrong");
  return data.user;
}
async function continueSignIn() {
  const email = field("email");
  const current = await signedInUser();
  // The link's tab may be ahead: going on as well would repeat the app's sign-in.
  if (current) {
    return { notice: current.email === email.trim().toLowerCase()
      ? "You are already signed in, probably in another tab. Continue there, or reload this page."
      : "This browser is signed in as " + current.email + ". Sign out there first to continue with " + email + "." };
  }
  try {
    return await api("signin", { email, password: field("password") });
  } catch (err) {
    if (err.code !== "email_not_verified") throw err;
    return { early: true, notice: "Not verified yet. Open the link we sent to " + email + ", then select Continue." };
  }
}
if (continueButton) {
  continueButton.addEventListener("click", () => run(continueSignIn, (data) => {
    if (!data.notice) { setBusy(true); location.assign(cfg.redirectTo); return; }
    showNotice(data.notice);
    // Every try counts toward the sign-in limit of the address.
    if (data.early) { continueButton.disabled = true; continuePause = setTimeout(() => { continueButton.disabled = false; }, 5000); }
  }, true));
  document.getElementById("waiting-back").addEventListener("click", () => {
    showWaiting(false); errorBox.hidden = true; noticeBox.hidden = true;
  });
}
function sendMagicLink() {
  if (!validWithoutPassword()) return;
  const body = { ...signUpBody(form), redirect: cfg.redirectTo };
  run(() => api(cfg.emailCode ? "email-code" : "magic-link", body), () => {
    if (!cfg.emailCode || !codeForm) { showNotice("Check your inbox: we sent a sign-in link to " + body.email + "."); return; }
    codeEmail = body.email;
    showCodeStep(true);
    showNotice("We emailed " + (cfg.magicLink ? "a sign-in link and a code" : "a code") + " to " + body.email + ". Enter the code to continue.");
    codeForm.querySelector("input").focus();
  });
}
if (codeForm) {
  const codeInput = codeForm.querySelector("input");
  codeInput.addEventListener("input", () => { codeInput.value = codeInput.value.replace(/\\D/g, "").slice(0, 6); });
  codeForm.addEventListener("submit", (event) => {
    event.preventDefault();
    run(() => api("email-code/verify", { email: codeEmail, code: codeInput.value }));
  });
  document.getElementById("code-back").addEventListener("click", () => {
    codeForm.reset(); showCodeStep(false); errorBox.hidden = true; noticeBox.hidden = true;
  });
}
if (cfg.mode === "verified") location.replace(cfg.redirectTo);
const magicButton = document.getElementById("magic");
if (magicButton) magicButton.addEventListener("click", sendMagicLink);
const magicForm = document.getElementById("magic-form");
if (magicForm) magicForm.addEventListener("submit", () => { setTimeout(() => setBusy(true), 0); });
if (resendButton) resendButton.addEventListener("click", () => {
  run(() => api("email/verify/request", { email: field("email"), redirect: cfg.redirectTo }), () => showNotice("Verification email sent. Check your inbox."), true);
});
if (form && (cfg.mode === "sign-in" || cfg.mode === "sign-up")) form.addEventListener("submit", (event) => {
  event.preventDefault();
  if (cfg.magicLinkPrimary) { sendMagicLink(); return; }
  if (!cfg.password) { run(() => passkeySignUp(signUpBody(form))); return; }
  const body = { ...signUpBody(form), password: field("password") };
  if (cfg.mode === "sign-up") body.redirect = cfg.redirectTo;
  run(() => api(cfg.mode === "sign-in" ? "signin" : "signup", body), null, true);
});
if (form && cfg.mode === "forgot-password") form.addEventListener("submit", (event) => {
  event.preventDefault();
  run(() => api("password/forgot", { email: field("email"), redirect: cfg.redirectTo }), () => { form.reset(); showNotice("If an account exists for that email, we sent a link to reset your password."); });
});
if (form && cfg.mode === "reset-password") form.addEventListener("submit", (event) => {
  event.preventDefault();
  if (field("password") !== field("confirm")) { showError("The passwords do not match."); return; }
  run(() => api("password/reset", { token: cfg.token, password: field("password") }), () => {
    const next = new URL("sign-in", base);
    next.searchParams.set("redirectTo", cfg.redirectTo);
    next.searchParams.set("ploy_auth_status", "password_reset");
    location.assign(next);
  });
});
`;

export function escapeHtml(value: string): string {
	return value
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&#39;");
}

function jsonForScript(value: unknown): string {
	return JSON.stringify(value)
		.replace(/</g, "\\u003c")
		.replace(/>/g, "\\u003e")
		.replace(/&/g, "\\u0026");
}

export function hostedPageHeaders(
	nonce: string,
	options: {
		turnstile?: boolean;
		/** The page URL holds a token: keep it out of every referrer. */
		secretUrl?: boolean;
	} = {},
): Record<string, string> {
	// Turnstile loads its script and runs its challenge in a frame from Cloudflare.
	const turnstile = options.turnstile ? ` ${TURNSTILE_ORIGIN}` : "";
	return {
		"Content-Security-Policy": [
			"default-src 'none'",
			`script-src 'nonce-${nonce}'${turnstile}`,
			`style-src 'nonce-${nonce}'`,
			"img-src 'self' data:",
			"connect-src 'self'",
			...(options.turnstile ? [`frame-src ${TURNSTILE_ORIGIN}`] : []),
			"form-action 'self'",
			"frame-ancestors 'none'",
			"base-uri 'none'",
		].join("; "),
		"Cache-Control": "no-store",
		// `no-referrer` would also blank the Origin the form routes check.
		"Referrer-Policy": options.secretUrl ? "strict-origin" : "same-origin",
		"X-Content-Type-Options": "nosniff",
		"X-Frame-Options": "DENY",
	};
}

function pageHref(page: string, redirectTo: string): string {
	return escapeHtml(`${page}?redirectTo=${encodeURIComponent(redirectTo)}`);
}

function renderDocument(options: {
	title: string;
	heading: string;
	subtitle: string;
	appName: string;
	error: string | null;
	notice: string | null;
	body: string;
	footer: string;
	config: Record<string, unknown>;
	nonce: string;
	/** Load the Turnstile script for a widget in `body`. */
	turnstile?: boolean;
}): string {
	const { nonce } = options;
	const appName = escapeHtml(options.appName);
	const turnstileScript = options.turnstile
		? `\n<script nonce="${nonce}" src="${TURNSTILE_ORIGIN}/turnstile/v0/api.js" async defer></script>`
		: "";
	return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${escapeHtml(options.title)} · ${appName}</title>
<style nonce="${nonce}">${CSS}</style>
</head>
<body>
<main>
<h1>${escapeHtml(options.heading)}</h1>
<p class="subtitle">${escapeHtml(options.subtitle)} ${appName}</p>
<div id="error" class="error" role="alert"${options.error ? "" : " hidden"}>${options.error ? escapeHtml(options.error) : ""}</div>
<div id="notice" class="notice" role="status"${options.notice ? "" : " hidden"}>${options.notice ? escapeHtml(options.notice) : ""}</div>
${options.body}
${options.footer}
<div class="branding">Secured by Ploy Auth</div>
</main>
<script type="application/json" id="ploy-auth-config">${jsonForScript(options.config)}</script>
<script nonce="${nonce}">${SCRIPT}</script>${turnstileScript}
</body>
</html>`;
}

/**
 * Full-page sign-in or sign-up UI served at `/_ploy/auth/sign-in` and
 * `/_ploy/auth/sign-up`. Self-contained: no external scripts, styles or fonts.
 */
export function renderHostedPage(options: HostedPageOptions): string {
	const { mode, settings, nonce } = options;
	const turnstileSiteKey = options.turnstileSiteKey ?? null;
	const isSignIn = mode === "sign-in";
	const signupsOpen = settings.allowSignups;
	const providers = Object.keys(settings.providers) as AuthProviderId[];
	const magicLink = Boolean(options.magicLinkEnabled);
	const emailCode = Boolean(options.emailCodeEnabled);
	// A sign-in link, a code, or both in one email.
	const emailSignIn = magicLink || emailCode;
	const emailLabel =
		emailCode && !magicLink
			? "Email me a sign-in code"
			: "Email me a sign-in link";
	// Without passwords the sign-in email is the form's main action, unless a
	// passkey sign-up takes that place.
	const magicLinkPrimary =
		emailSignIn &&
		!settings.passwordEnabled &&
		(isSignIn || !settings.passkeyEnabled);
	const showForm =
		settings.passwordEnabled ||
		(!isSignIn && settings.passkeyEnabled) ||
		emailSignIn;
	const otherMode = isSignIn ? "sign-up" : "sign-in";
	const otherHref = pageHref(otherMode, options.redirectTo);
	const errorMessage = options.error
		? (ERROR_MESSAGES[options.error] ?? "Sign-in failed. Please try again.")
		: null;
	const notice = options.status
		? (STATUS_MESSAGES[options.status] ?? null)
		: null;
	const forgotLink =
		isSignIn && options.passwordResetEnabled
			? `<a class="row-link" href="${pageHref("forgot-password", options.redirectTo)}">Forgot password?</a>`
			: "";

	const providerButtons = providers
		.map(
			(id) =>
				`<button type="button" class="alt" data-provider="${id}">${ICONS[id]}<span>Continue with ${escapeHtml(OAUTH_PROVIDERS[id].name)}</span></button>`,
		)
		.join("");
	const passkeyButton =
		settings.passkeyEnabled && (isSignIn || settings.passwordEnabled)
			? `<button type="button" class="alt" id="passkey">${ICONS.passkey}<span>${isSignIn ? "Sign in with a passkey" : "Use a passkey instead of a password"}</span></button>`
			: "";
	const methods = providerButtons + (isSignIn ? passkeyButton : "");
	const magicButton =
		emailSignIn && !magicLinkPrimary
			? `<button type="button" class="alt" id="magic">${ICONS.mail}<span>${emailLabel}</span></button>`
			: "";
	const codeForm = emailCode
		? `<form id="code-form" method="post" hidden><div><label for="code">Sign-in code</label><input id="code" name="code" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9]{6}" maxlength="6" placeholder="123456" required></div><button type="submit" class="primary">Continue</button><button type="button" class="alt" id="code-back">Use a different email</button></form>`
		: "";

	const waitingStep =
		!isSignIn && settings.passwordEnabled
			? '<div class="methods" id="waiting" hidden><button type="button" class="primary" id="continue">Continue</button><button type="button" class="alt" id="waiting-back">Use a different email</button></div>'
			: "";

	const fields = [
		!isSignIn && settings.requireName
			? '<div><label for="name">Name</label><input id="name" name="name" autocomplete="name" required></div>'
			: "",
		// A sign-in link for an unknown address creates the account, which then
		// needs a name; the field appears when the server asks for it.
		isSignIn && emailSignIn && signupsOpen && settings.requireName
			? '<div id="name-row" hidden><label for="name">Name</label><input id="name" name="name" autocomplete="name" required disabled></div>'
			: "",
		`<div><label for="email">Email address</label><input id="email" name="email" type="email" autocomplete="${isSignIn ? "username webauthn" : "email"}" required></div>`,
		settings.passwordEnabled
			? `<div><label for="password">Password</label><input id="password" name="password" type="password" autocomplete="${isSignIn ? "current-password" : "new-password"}" ${isSignIn ? "" : `minlength="${MIN_PASSWORD_LENGTH}"`} required>${forgotLink}</div>`
			: "",
		turnstileSiteKey
			? `<div class="cf-turnstile" data-sitekey="${escapeHtml(turnstileSiteKey)}" data-size="flexible"></div>`
			: "",
	].join("");

	const submitLabel = magicLinkPrimary
		? emailLabel
		: isSignIn
			? "Continue"
			: settings.passwordEnabled
				? "Create account"
				: "Continue with a passkey";

	const body =
		!isSignIn && !signupsOpen
			? `<p class="subtitle">Sign-ups are disabled for this app.</p>`
			: `${methods ? `<div class="methods" id="methods">${methods}</div>` : ""}${methods && showForm ? '<div class="divider" id="divider">or</div>' : ""}${
					showForm
						? `<form id="form" method="post">${fields}<button type="submit" class="primary">${submitLabel}</button>${isSignIn ? `${magicButton}<button type="button" class="alt" id="resend" hidden>Resend verification email</button>` : passkeyButton + magicButton}</form>${waitingStep}${codeForm}`
						: ""
				}`;

	const footer =
		isSignIn && !signupsOpen
			? ""
			: `<p class="footer">${isSignIn ? "Don&#39;t have an account?" : "Already have an account?"} <a href="${otherHref}">${isSignIn ? "Sign up" : "Sign in"}</a></p>`;

	return renderDocument({
		title: isSignIn ? "Sign in" : "Sign up",
		heading: isSignIn ? "Sign in" : "Create your account",
		subtitle: isSignIn ? "to continue to" : "for",
		appName: options.appName,
		error: errorMessage,
		notice,
		body,
		footer,
		config: {
			mode,
			password: settings.passwordEnabled,
			magicLinkPrimary,
			magicLink,
			emailCode,
			redirectTo: options.redirectTo,
		},
		nonce,
		turnstile: Boolean(turnstileSiteKey) && showForm,
	});
}

function backToSignIn(redirectTo: string, page = "sign-in"): string {
	return `<p class="footer"><a href="${pageHref(page, redirectTo)}">Back to sign in</a></p>`;
}

/**
 * `/_ploy/auth/magic-link/verify?token=`: confirms the sign-in with a button
 * that posts the token back, so a mail scanner fetching the link does not use
 * it up. A null token means the link is invalid, expired or already used.
 */
export function renderMagicLinkPage(
	options: PasswordPageOptions & {
		token: string | null;
		email: string | null;
	},
): string {
	const { token, email } = options;
	const body =
		token && email
			? `<form id="magic-form" method="post" action="verify"><input type="hidden" name="token" value="${escapeHtml(token)}"><input type="hidden" name="redirect" value="${escapeHtml(options.redirectTo)}"><button type="submit" class="primary">Continue as ${escapeHtml(email)}</button></form>`
			: "";
	return renderDocument({
		title: "Sign in",
		heading: "Sign in",
		subtitle: "to continue to",
		appName: options.appName,
		error: token && email ? null : (ERROR_MESSAGES.invalid_token ?? null),
		notice: null,
		body,
		footer: backToSignIn(options.redirectTo, "../sign-in"),
		config: { mode: "magic-link", redirectTo: options.redirectTo },
		nonce: options.nonce,
	});
}

/**
 * `/_ploy/auth/email/verify?token=` outside the browser that signed up: the
 * address is verified by the button, so opening the link changes nothing.
 */
export function renderVerifyEmailPage(
	options: PasswordPageOptions & { token: string; email: string },
): string {
	return renderDocument({
		title: "Verify your email",
		heading: "Verify your email",
		subtitle: "to continue to",
		appName: options.appName,
		error: null,
		notice: null,
		body: `<p class="subtitle">Only continue if you created this account. If you did not sign up, close this page.</p><form id="magic-form" method="post" action="verify"><input type="hidden" name="token" value="${escapeHtml(options.token)}"><input type="hidden" name="redirect" value="${escapeHtml(options.redirectTo)}"><button type="submit" class="primary">Verify ${escapeHtml(options.email)}</button></form>`,
		footer: backToSignIn(options.redirectTo, "../sign-in"),
		config: { mode: "verify-email", redirectTo: options.redirectTo },
		nonce: options.nonce,
	});
}

/**
 * The outcome of that button. Goes on to the app by itself; the link is for
 * browsers without scripts.
 */
export function renderVerifiedPage(
	options: PasswordPageOptions & { error: string | null },
): string {
	return renderDocument({
		title: "Verify your email",
		heading: "Verify your email",
		subtitle: "to continue to",
		appName: options.appName,
		error: options.error
			? (ERROR_MESSAGES[options.error] ??
				"Something went wrong. Please try again.")
			: null,
		notice: options.error ? null : "Your email address is verified.",
		body: "",
		footer: `<p class="footer"><a href="${escapeHtml(options.redirectTo)}">Continue</a></p>`,
		config: { mode: "verified", redirectTo: options.redirectTo },
		nonce: options.nonce,
	});
}

/** `/_ploy/auth/forgot-password`: asks for the email to send a reset link to. */
export function renderForgotPasswordPage(
	options: PasswordPageOptions & { available: boolean },
): string {
	const body = options.available
		? `<form id="form" method="post"><div><label for="email">Email address</label><input id="email" name="email" type="email" autocomplete="email" required></div><button type="submit" class="primary">Send reset link</button></form>`
		: `<p class="subtitle">Password reset is not available for this app.</p>`;
	return renderDocument({
		title: "Forgot password",
		heading: "Reset your password",
		subtitle: "for",
		appName: options.appName,
		error: null,
		notice: null,
		body,
		footer: backToSignIn(options.redirectTo),
		config: { mode: "forgot-password", redirectTo: options.redirectTo },
		nonce: options.nonce,
	});
}

/**
 * `/_ploy/auth/reset-password?token=`: choose a new password. A null token
 * means the link is invalid, expired or already used.
 */
export function renderResetPasswordPage(
	options: PasswordPageOptions & { token: string | null },
): string {
	const body = options.token
		? `<form id="form" method="post"><div><label for="password">New password</label><input id="password" name="password" type="password" autocomplete="new-password" minlength="${MIN_PASSWORD_LENGTH}" required></div><div><label for="confirm">Confirm new password</label><input id="confirm" name="confirm" type="password" autocomplete="new-password" minlength="${MIN_PASSWORD_LENGTH}" required></div><button type="submit" class="primary">Change password</button></form>`
		: `<p class="footer"><a href="${pageHref("forgot-password", options.redirectTo)}">Request a new link</a></p>`;
	return renderDocument({
		title: "Reset password",
		heading: "Choose a new password",
		subtitle: "for",
		appName: options.appName,
		error: options.token ? null : (ERROR_MESSAGES.invalid_token ?? null),
		notice: null,
		body,
		footer: backToSignIn(options.redirectTo),
		config: {
			mode: "reset-password",
			redirectTo: options.redirectTo,
			token: options.token,
		},
		nonce: options.nonce,
	});
}
