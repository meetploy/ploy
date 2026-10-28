import { useEffect } from "react";

import type { AuthAppearance } from "./types.js";
import type { CSSProperties } from "react";

const STYLE_ID = "ploy-auth-styles";

const light = `
  --ploy-auth-primary: #2e2e2e;
  --ploy-auth-primary-hover: #1a1a1a;
  --ploy-auth-primary-foreground: #ffffff;
  --ploy-auth-background: #ffffff;
  --ploy-auth-foreground: #111827;
  --ploy-auth-muted: #6b7280;
  --ploy-auth-label: #374151;
  --ploy-auth-border: #e5e7eb;
  --ploy-auth-input-border: #d1d5db;
  --ploy-auth-input-background: #ffffff;
  --ploy-auth-hover: #f9fafb;
  --ploy-auth-danger: #dc2626;
  --ploy-auth-danger-background: #fef2f2;
  --ploy-auth-danger-border: #fecaca;
  --ploy-auth-ring: rgba(17, 24, 39, 0.1);
`;

const dark = `
  --ploy-auth-primary: #f9fafb;
  --ploy-auth-primary-hover: #e5e7eb;
  --ploy-auth-primary-foreground: #111827;
  --ploy-auth-background: #1f2937;
  --ploy-auth-foreground: #f9fafb;
  --ploy-auth-muted: #9ca3af;
  --ploy-auth-label: #d1d5db;
  --ploy-auth-border: #374151;
  --ploy-auth-input-border: #374151;
  --ploy-auth-input-background: #111827;
  --ploy-auth-hover: #374151;
  --ploy-auth-danger: #fca5a5;
  --ploy-auth-danger-background: rgba(220, 38, 38, 0.1);
  --ploy-auth-danger-border: rgba(220, 38, 38, 0.3);
  --ploy-auth-ring: rgba(249, 250, 251, 0.1);
`;

// Every component root carries .ploy-auth-root. Colors are CSS variables so
// apps can theme them from their own stylesheet or the `appearance` prop.
const css = `
.ploy-auth-root {
${light}
  --ploy-auth-radius: 8px;
  --ploy-auth-font-family: inherit;
  font-family: var(--ploy-auth-font-family);
  color: var(--ploy-auth-foreground);
  box-sizing: border-box;
}
.ploy-auth-root *, .ploy-auth-root *::before, .ploy-auth-root *::after { box-sizing: border-box; }
@media (prefers-color-scheme: dark) {
  .ploy-auth-root:not([data-ploy-theme="light"]) {
${dark}
  }
}
.dark .ploy-auth-root:not([data-ploy-theme="light"]),
.ploy-auth-root[data-ploy-theme="dark"] {
${dark}
}
.ploy-auth-root[data-ploy-theme="light"] {
${light}
}

.ploy-auth-container { width: 100%; max-width: 400px; margin-left: auto; margin-right: auto; }
.ploy-auth-container.ploy-auth-wide { max-width: 560px; }
.ploy-auth-card {
  background-color: var(--ploy-auth-background);
  border-radius: calc(var(--ploy-auth-radius) * 2);
  box-shadow: 0 1px 3px 0 rgba(0, 0, 0, 0.1), 0 1px 2px -1px rgba(0, 0, 0, 0.1);
  border: 1px solid var(--ploy-auth-border);
  padding: 32px;
}
@media (min-width: 640px) { .ploy-auth-card { padding: 40px; } }
.ploy-auth-header { text-align: center; margin-bottom: 32px; }
.ploy-auth-title { font-size: 20px; font-weight: 700; color: var(--ploy-auth-foreground); margin: 0 0 8px 0; }
.ploy-auth-subtitle { color: var(--ploy-auth-muted); font-size: 14px; margin: 0; }
.ploy-auth-form { display: flex; flex-direction: column; gap: 16px; }
.ploy-auth-field { display: flex; flex-direction: column; }
.ploy-auth-label { display: block; font-size: 14px; font-weight: 500; color: var(--ploy-auth-label); margin-bottom: 6px; }
.ploy-auth-input {
  width: 100%;
  padding: 10px 12px;
  border: 1px solid var(--ploy-auth-input-border);
  border-radius: var(--ploy-auth-radius);
  font: inherit;
  font-size: 14px;
  line-height: 1.5;
  color: var(--ploy-auth-foreground);
  background-color: var(--ploy-auth-input-background);
  transition: border-color 0.15s ease, box-shadow 0.15s ease;
}
.ploy-auth-input:focus { outline: none; border-color: var(--ploy-auth-foreground); box-shadow: 0 0 0 3px var(--ploy-auth-ring); }
.ploy-auth-input:disabled { opacity: 0.5; cursor: not-allowed; }
.ploy-auth-input::placeholder { color: var(--ploy-auth-muted); }
.ploy-auth-code-input { text-align: center; font-size: 24px; letter-spacing: 0.4em; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
.ploy-auth-error {
  color: var(--ploy-auth-danger);
  font-size: 14px;
  background-color: var(--ploy-auth-danger-background);
  border: 1px solid var(--ploy-auth-danger-border);
  border-radius: var(--ploy-auth-radius);
  padding: 8px 12px;
}
.ploy-auth-button {
  width: 100%;
  background-color: var(--ploy-auth-primary);
  color: var(--ploy-auth-primary-foreground);
  font: inherit;
  font-weight: 500;
  font-size: 14px;
  padding: 10px 16px;
  border-radius: var(--ploy-auth-radius);
  border: none;
  cursor: pointer;
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  transition: background-color 0.15s ease;
  margin-top: 8px;
}
.ploy-auth-button:hover:not(:disabled) { background-color: var(--ploy-auth-primary-hover); }
.ploy-auth-button:disabled { opacity: 0.5; cursor: not-allowed; }
.ploy-auth-button-icon { width: 16px; height: 16px; opacity: 0.7; }
.ploy-auth-footer { margin-top: 32px; text-align: center; }
.ploy-auth-footer-text { font-size: 14px; color: var(--ploy-auth-muted); margin: 24px 0 0 0; text-align: center; }
.ploy-auth-footer-link {
  color: var(--ploy-auth-foreground);
  font: inherit;
  font-weight: 500;
  background: none;
  border: none;
  padding: 0;
  cursor: pointer;
  text-decoration: none;
}
.ploy-auth-footer-link:hover { text-decoration: underline; }
.ploy-auth-notice {
  color: var(--ploy-auth-foreground);
  font-size: 14px;
  background-color: var(--ploy-auth-hover);
  border: 1px solid var(--ploy-auth-border);
  border-radius: var(--ploy-auth-radius);
  padding: 8px 12px;
}
.ploy-auth-inline-link {
  display: block;
  margin-top: 6px;
  text-align: right;
  font: inherit;
  font-size: 13px;
  color: var(--ploy-auth-muted);
  background: none;
  border: none;
  padding: 0;
  cursor: pointer;
  text-decoration: none;
}
.ploy-auth-inline-link:hover { color: var(--ploy-auth-foreground); text-decoration: underline; }
.ploy-auth-branding {
  margin-top: 24px;
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  color: var(--ploy-auth-muted);
  font-size: 14px;
  padding-top: 24px;
  border-top: 1px solid var(--ploy-auth-border);
}
.ploy-auth-branding-logo { display: flex; align-items: center; gap: 4px; font-weight: 600; }
.ploy-auth-branding-icon { width: 16px; height: 16px; }
.ploy-auth-social-buttons { display: flex; flex-wrap: wrap; gap: 12px; margin-bottom: 24px; }
.ploy-auth-social-button {
  flex: 1;
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  background-color: var(--ploy-auth-background);
  border: 1px solid var(--ploy-auth-border);
  border-radius: var(--ploy-auth-radius);
  padding: 10px 16px;
  font: inherit;
  font-size: 14px;
  font-weight: 500;
  color: var(--ploy-auth-label);
  cursor: pointer;
  white-space: nowrap;
  transition: background-color 0.15s ease;
}
.ploy-auth-social-button:hover:not(:disabled) { background-color: var(--ploy-auth-hover); }
.ploy-auth-social-button:disabled { opacity: 0.6; cursor: not-allowed; }
.ploy-auth-social-icon { width: 16px; height: 16px; flex-shrink: 0; }
.ploy-auth-divider { position: relative; display: flex; align-items: center; justify-content: center; margin-bottom: 24px; }
.ploy-auth-divider-line { position: absolute; inset: 0; display: flex; align-items: center; }
.ploy-auth-divider-line::before { content: ''; width: 100%; border-top: 1px solid var(--ploy-auth-border); }
.ploy-auth-divider-text { position: relative; background-color: var(--ploy-auth-background); padding: 0 12px; color: var(--ploy-auth-muted); font-size: 14px; }

.ploy-auth-user-button { position: relative; display: inline-block; }
.ploy-auth-avatar {
  width: 32px;
  height: 32px;
  border-radius: 9999px;
  border: 1px solid var(--ploy-auth-border);
  background-color: var(--ploy-auth-primary);
  color: var(--ploy-auth-primary-foreground);
  font: inherit;
  font-size: 12px;
  font-weight: 600;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  overflow: hidden;
  cursor: pointer;
  padding: 0;
}
.ploy-auth-avatar img { width: 100%; height: 100%; object-fit: cover; }
.ploy-auth-menu {
  position: absolute;
  right: 0;
  top: calc(100% + 8px);
  z-index: 50;
  min-width: 240px;
  background-color: var(--ploy-auth-background);
  border: 1px solid var(--ploy-auth-border);
  border-radius: var(--ploy-auth-radius);
  box-shadow: 0 10px 15px -3px rgba(0, 0, 0, 0.1), 0 4px 6px -4px rgba(0, 0, 0, 0.1);
  padding: 4px;
}
.ploy-auth-menu-header { padding: 8px 12px; border-bottom: 1px solid var(--ploy-auth-border); margin-bottom: 4px; }
.ploy-auth-menu-name { font-size: 14px; font-weight: 600; color: var(--ploy-auth-foreground); }
.ploy-auth-menu-email { font-size: 13px; color: var(--ploy-auth-muted); overflow: hidden; text-overflow: ellipsis; }
.ploy-auth-menu-item {
  display: block;
  width: 100%;
  text-align: left;
  padding: 8px 12px;
  border: none;
  background: none;
  border-radius: calc(var(--ploy-auth-radius) - 2px);
  font: inherit;
  font-size: 14px;
  color: var(--ploy-auth-label);
  text-decoration: none;
  cursor: pointer;
}
.ploy-auth-menu-item:hover { background-color: var(--ploy-auth-hover); }

.ploy-auth-section { padding-top: 24px; margin-top: 24px; border-top: 1px solid var(--ploy-auth-border); }
.ploy-auth-section:first-of-type { padding-top: 0; margin-top: 0; border-top: none; }
.ploy-auth-section-title { font-size: 14px; font-weight: 600; color: var(--ploy-auth-foreground); margin: 0 0 12px 0; }
.ploy-auth-row { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 8px 0; }
.ploy-auth-row-main { display: flex; align-items: center; gap: 10px; min-width: 0; }
.ploy-auth-row-text { font-size: 14px; color: var(--ploy-auth-foreground); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.ploy-auth-row-meta { font-size: 12px; color: var(--ploy-auth-muted); }
.ploy-auth-small-button {
  flex-shrink: 0;
  padding: 6px 10px;
  border-radius: var(--ploy-auth-radius);
  border: 1px solid var(--ploy-auth-border);
  background-color: var(--ploy-auth-background);
  color: var(--ploy-auth-label);
  font: inherit;
  font-size: 13px;
  font-weight: 500;
  cursor: pointer;
}
.ploy-auth-small-button:hover:not(:disabled) { background-color: var(--ploy-auth-hover); }
.ploy-auth-small-button:disabled { opacity: 0.5; cursor: not-allowed; }
.ploy-auth-small-button.ploy-auth-danger { color: var(--ploy-auth-danger); }
`;

let injected = false;

/**
 * Injects the Ploy Auth styles into the document.
 * Safe to call multiple times - styles are only injected once.
 */
export function injectStyles(): void {
	if (typeof document === "undefined") {
		return;
	}
	if (injected) {
		return;
	}
	if (document.getElementById(STYLE_ID)) {
		injected = true;
		return;
	}

	const style = document.createElement("style");
	style.id = STYLE_ID;
	style.textContent = css;
	document.head.appendChild(style);
	injected = true;
}

/**
 * React hook that injects Ploy Auth styles on mount.
 */
export function useStyles(): void {
	useEffect(() => {
		injectStyles();
	}, []);
}

const VARIABLE_NAMES: Record<
	keyof NonNullable<AuthAppearance["variables"]>,
	string
> = {
	colorPrimary: "--ploy-auth-primary",
	colorPrimaryHover: "--ploy-auth-primary-hover",
	colorPrimaryForeground: "--ploy-auth-primary-foreground",
	colorBackground: "--ploy-auth-background",
	colorText: "--ploy-auth-foreground",
	colorTextSecondary: "--ploy-auth-muted",
	colorBorder: "--ploy-auth-border",
	colorInputBackground: "--ploy-auth-input-background",
	colorInputBorder: "--ploy-auth-input-border",
	colorDanger: "--ploy-auth-danger",
	borderRadius: "--ploy-auth-radius",
	fontFamily: "--ploy-auth-font-family",
};

/**
 * Root props for a component: theme attribute plus appearance variables as
 * inline CSS custom properties.
 */
export function rootProps(
	theme: "auto" | "light" | "dark",
	appearance: AuthAppearance | undefined,
	className: string,
): {
	className: string;
	style?: CSSProperties;
	"data-ploy-theme"?: "light" | "dark";
} {
	const style: Record<string, string> = {};
	for (const [key, value] of Object.entries(appearance?.variables ?? {})) {
		const name = VARIABLE_NAMES[key as keyof typeof VARIABLE_NAMES];
		if (name && typeof value === "string" && value) {
			style[name] = value;
		}
	}
	return {
		className: `ploy-auth-root ${className}`.trim(),
		...(Object.keys(style).length > 0 ? { style: style as CSSProperties } : {}),
		...(theme !== "auto" ? { "data-ploy-theme": theme } : {}),
	};
}

// Class name constants for type safety
export const styles = {
	container: "ploy-auth-container",
	wide: "ploy-auth-wide",
	card: "ploy-auth-card",
	header: "ploy-auth-header",
	title: "ploy-auth-title",
	subtitle: "ploy-auth-subtitle",
	form: "ploy-auth-form",
	field: "ploy-auth-field",
	label: "ploy-auth-label",
	input: "ploy-auth-input",
	codeInput: "ploy-auth-input ploy-auth-code-input",
	error: "ploy-auth-error",
	button: "ploy-auth-button",
	buttonIcon: "ploy-auth-button-icon",
	footer: "ploy-auth-footer",
	footerText: "ploy-auth-footer-text",
	footerLink: "ploy-auth-footer-link",
	notice: "ploy-auth-notice",
	inlineLink: "ploy-auth-inline-link",
	branding: "ploy-auth-branding",
	brandingLogo: "ploy-auth-branding-logo",
	brandingIcon: "ploy-auth-branding-icon",
	socialButtons: "ploy-auth-social-buttons",
	socialButton: "ploy-auth-social-button",
	socialIcon: "ploy-auth-social-icon",
	divider: "ploy-auth-divider",
	dividerLine: "ploy-auth-divider-line",
	dividerText: "ploy-auth-divider-text",
	userButton: "ploy-auth-user-button",
	avatar: "ploy-auth-avatar",
	menu: "ploy-auth-menu",
	menuHeader: "ploy-auth-menu-header",
	menuName: "ploy-auth-menu-name",
	menuEmail: "ploy-auth-menu-email",
	menuItem: "ploy-auth-menu-item",
	section: "ploy-auth-section",
	sectionTitle: "ploy-auth-section-title",
	row: "ploy-auth-row",
	rowMain: "ploy-auth-row-main",
	rowText: "ploy-auth-row-text",
	rowMeta: "ploy-auth-row-meta",
	smallButton: "ploy-auth-small-button",
	danger: "ploy-auth-danger",
} as const;
