import { useEffect } from "react";

const STYLE_ID = "ploy-auth-styles";

// CSS styles for auth components - these get injected into the document once
const css = `
.ploy-auth-container {
  width: 100%;
  max-width: 400px;
  margin-left: auto;
  margin-right: auto;
}

.ploy-auth-card {
  background-color: #ffffff;
  border-radius: 16px;
  box-shadow: 0 1px 3px 0 rgba(0, 0, 0, 0.1), 0 1px 2px -1px rgba(0, 0, 0, 0.1);
  border: 1px solid #f3f4f6;
  padding: 32px;
}

@media (min-width: 640px) {
  .ploy-auth-card {
    padding: 40px;
  }
}

.ploy-auth-header {
  text-align: center;
  margin-bottom: 32px;
}

.ploy-auth-title {
  font-size: 20px;
  font-weight: 700;
  color: #111827;
  margin: 0 0 8px 0;
}

.ploy-auth-subtitle {
  color: #6b7280;
  font-size: 14px;
  margin: 0;
}

.ploy-auth-form {
  display: flex;
  flex-direction: column;
  gap: 16px;
}

.ploy-auth-field {
  display: flex;
  flex-direction: column;
}

.ploy-auth-label {
  display: block;
  font-size: 14px;
  font-weight: 500;
  color: #374151;
  margin-bottom: 6px;
}

.ploy-auth-input {
  width: 100%;
  padding: 10px 12px;
  border: 1px solid #d1d5db;
  border-radius: 8px;
  font-size: 14px;
  line-height: 1.5;
  color: #111827;
  background-color: #ffffff;
  transition: border-color 0.15s ease, box-shadow 0.15s ease;
  box-sizing: border-box;
}

.ploy-auth-input:focus {
  outline: none;
  border-color: #111827;
  box-shadow: 0 0 0 3px rgba(17, 24, 39, 0.1);
}

.ploy-auth-input:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.ploy-auth-input::placeholder {
  color: #9ca3af;
}

.ploy-auth-error {
  color: #dc2626;
  font-size: 14px;
  background-color: #fef2f2;
  border: 1px solid #fecaca;
  border-radius: 8px;
  padding: 8px 12px;
}

.ploy-auth-button {
  width: 100%;
  background-color: #2e2e2e;
  color: #ffffff;
  font-weight: 500;
  padding: 10px 16px;
  border-radius: 8px;
  border: none;
  font-size: 14px;
  cursor: pointer;
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  transition: background-color 0.15s ease;
  margin-top: 8px;
}

.ploy-auth-button:hover:not(:disabled) {
  background-color: #1a1a1a;
}

.ploy-auth-button:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.ploy-auth-button-icon {
  width: 16px;
  height: 16px;
  color: #9ca3af;
  transition: color 0.15s ease;
}

.ploy-auth-button:hover:not(:disabled) .ploy-auth-button-icon {
  color: #ffffff;
}

.ploy-auth-footer {
  margin-top: 32px;
  text-align: center;
}

.ploy-auth-footer-text {
  font-size: 14px;
  color: #6b7280;
  margin: 24px 0 0 0;
  text-align: center;
}

.ploy-auth-footer-link {
  color: #111827;
  font-weight: 500;
  background: none;
  border: none;
  padding: 0;
  cursor: pointer;
  text-decoration: none;
}

.ploy-auth-footer-link:hover {
  text-decoration: underline;
}

.ploy-auth-branding {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  color: #9ca3af;
  font-size: 14px;
  padding-top: 24px;
  border-top: 1px solid #f3f4f6;
}

.ploy-auth-branding-logo {
  display: flex;
  align-items: center;
  gap: 4px;
  color: #6b7280;
  font-weight: 600;
}

.ploy-auth-branding-icon {
  width: 16px;
  height: 16px;
}

/* Social and passkey buttons */
.ploy-auth-social-buttons {
  display: flex;
  flex-wrap: wrap;
  gap: 12px;
  margin-bottom: 24px;
}

.ploy-auth-social-button {
  flex: 1;
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  background-color: #ffffff;
  border: 1px solid #e5e7eb;
  border-radius: 8px;
  padding: 10px 16px;
  font-size: 14px;
  font-weight: 500;
  color: #374151;
  cursor: pointer;
  transition: background-color 0.15s ease;
}

.ploy-auth-social-button:hover {
  background-color: #f9fafb;
}

.ploy-auth-social-button:disabled {
  opacity: 0.6;
  cursor: not-allowed;
}

.ploy-auth-social-icon {
  width: 16px;
  height: 16px;
}

.ploy-auth-divider {
  position: relative;
  display: flex;
  align-items: center;
  justify-content: center;
  margin-bottom: 24px;
}

.ploy-auth-divider-line {
  position: absolute;
  inset: 0;
  display: flex;
  align-items: center;
}

.ploy-auth-divider-line::before {
  content: '';
  width: 100%;
  border-top: 1px solid #e5e7eb;
}

.ploy-auth-divider-text {
  position: relative;
  background-color: #ffffff;
  padding: 0 12px;
  color: #6b7280;
  font-size: 14px;
}

/* Dark mode styles - supports both prefers-color-scheme and .dark class */
@media (prefers-color-scheme: dark) {
  .ploy-auth-card {
    background-color: #1f2937;
    border-color: #374151;
  }

  .ploy-auth-title {
    color: #f9fafb;
  }

  .ploy-auth-subtitle {
    color: #9ca3af;
  }

  .ploy-auth-label {
    color: #d1d5db;
  }

  .ploy-auth-input {
    background-color: #111827;
    border-color: #374151;
    color: #f9fafb;
  }

  .ploy-auth-input:focus {
    border-color: #f9fafb;
    box-shadow: 0 0 0 3px rgba(249, 250, 251, 0.1);
  }

  .ploy-auth-input::placeholder {
    color: #6b7280;
  }

  .ploy-auth-error {
    background-color: rgba(220, 38, 38, 0.1);
    border-color: rgba(220, 38, 38, 0.3);
    color: #fca5a5;
  }

  .ploy-auth-button {
    background-color: #f9fafb;
    color: #111827;
  }

  .ploy-auth-button:hover:not(:disabled) {
    background-color: #e5e7eb;
  }

  .ploy-auth-footer-text {
    color: #9ca3af;
  }

  .ploy-auth-footer-link {
    color: #f9fafb;
  }

  .ploy-auth-branding {
    color: #6b7280;
    border-color: #374151;
  }

  .ploy-auth-branding-logo {
    color: #9ca3af;
  }

  .ploy-auth-social-button {
    background-color: #1f2937;
    border-color: #374151;
    color: #d1d5db;
  }

  .ploy-auth-social-button:hover {
    background-color: #374151;
  }

  .ploy-auth-divider-line::before {
    border-color: #374151;
  }

  .ploy-auth-divider-text {
    background-color: #1f2937;
    color: #9ca3af;
  }
}

/* Class-based dark mode (for apps using .dark class like Tailwind) */
.dark .ploy-auth-card {
  background-color: #1f2937;
  border-color: #374151;
}

.dark .ploy-auth-title {
  color: #f9fafb;
}

.dark .ploy-auth-subtitle {
  color: #9ca3af;
}

.dark .ploy-auth-label {
  color: #d1d5db;
}

.dark .ploy-auth-input {
  background-color: #111827;
  border-color: #374151;
  color: #f9fafb;
}

.dark .ploy-auth-input:focus {
  border-color: #f9fafb;
  box-shadow: 0 0 0 3px rgba(249, 250, 251, 0.1);
}

.dark .ploy-auth-input::placeholder {
  color: #6b7280;
}

.dark .ploy-auth-error {
  background-color: rgba(220, 38, 38, 0.1);
  border-color: rgba(220, 38, 38, 0.3);
  color: #fca5a5;
}

.dark .ploy-auth-button {
  background-color: #f9fafb;
  color: #111827;
}

.dark .ploy-auth-button:hover:not(:disabled) {
  background-color: #e5e7eb;
}

.dark .ploy-auth-footer-text {
  color: #9ca3af;
}

.dark .ploy-auth-footer-link {
  color: #f9fafb;
}

.dark .ploy-auth-branding {
  color: #6b7280;
  border-color: #374151;
}

.dark .ploy-auth-branding-logo {
  color: #9ca3af;
}

.dark .ploy-auth-social-button {
  background-color: #1f2937;
  border-color: #374151;
  color: #d1d5db;
}

.dark .ploy-auth-social-button:hover {
  background-color: #374151;
}

.dark .ploy-auth-divider-line::before {
  border-color: #374151;
}

.dark .ploy-auth-divider-text {
  background-color: #1f2937;
  color: #9ca3af;
}

/* Forced light theme (overrides both media query and .dark class) */
[data-ploy-theme="light"] .ploy-auth-title,
[data-ploy-theme="light"].ploy-auth-container .ploy-auth-title {
  color: #111827;
}

[data-ploy-theme="light"] .ploy-auth-subtitle,
[data-ploy-theme="light"].ploy-auth-container .ploy-auth-subtitle {
  color: #6b7280;
}

[data-ploy-theme="light"] .ploy-auth-label,
[data-ploy-theme="light"].ploy-auth-container .ploy-auth-label {
  color: #374151;
}

[data-ploy-theme="light"] .ploy-auth-input,
[data-ploy-theme="light"].ploy-auth-container .ploy-auth-input {
  background-color: #ffffff;
  border-color: #d1d5db;
  color: #111827;
}

[data-ploy-theme="light"] .ploy-auth-input:focus,
[data-ploy-theme="light"].ploy-auth-container .ploy-auth-input:focus {
  border-color: #111827;
  box-shadow: 0 0 0 3px rgba(17, 24, 39, 0.1);
}

[data-ploy-theme="light"] .ploy-auth-input::placeholder,
[data-ploy-theme="light"].ploy-auth-container .ploy-auth-input::placeholder {
  color: #9ca3af;
}

[data-ploy-theme="light"] .ploy-auth-error,
[data-ploy-theme="light"].ploy-auth-container .ploy-auth-error {
  background-color: #fef2f2;
  border-color: #fecaca;
  color: #dc2626;
}

[data-ploy-theme="light"] .ploy-auth-button,
[data-ploy-theme="light"].ploy-auth-container .ploy-auth-button {
  background-color: #2e2e2e;
  color: #ffffff;
}

[data-ploy-theme="light"] .ploy-auth-button:hover:not(:disabled),
[data-ploy-theme="light"].ploy-auth-container .ploy-auth-button:hover:not(:disabled) {
  background-color: #1a1a1a;
}

[data-ploy-theme="light"] .ploy-auth-footer-text,
[data-ploy-theme="light"].ploy-auth-container .ploy-auth-footer-text {
  color: #6b7280;
}

[data-ploy-theme="light"] .ploy-auth-footer-link,
[data-ploy-theme="light"].ploy-auth-container .ploy-auth-footer-link {
  color: #111827;
}

/* Forced dark theme (overrides media query when not in dark mode) */
[data-ploy-theme="dark"] .ploy-auth-title,
[data-ploy-theme="dark"].ploy-auth-container .ploy-auth-title {
  color: #f9fafb;
}

[data-ploy-theme="dark"] .ploy-auth-subtitle,
[data-ploy-theme="dark"].ploy-auth-container .ploy-auth-subtitle {
  color: #9ca3af;
}

[data-ploy-theme="dark"] .ploy-auth-label,
[data-ploy-theme="dark"].ploy-auth-container .ploy-auth-label {
  color: #d1d5db;
}

[data-ploy-theme="dark"] .ploy-auth-input,
[data-ploy-theme="dark"].ploy-auth-container .ploy-auth-input {
  background-color: #111827;
  border-color: #374151;
  color: #f9fafb;
}

[data-ploy-theme="dark"] .ploy-auth-input:focus,
[data-ploy-theme="dark"].ploy-auth-container .ploy-auth-input:focus {
  border-color: #f9fafb;
  box-shadow: 0 0 0 3px rgba(249, 250, 251, 0.1);
}

[data-ploy-theme="dark"] .ploy-auth-input::placeholder,
[data-ploy-theme="dark"].ploy-auth-container .ploy-auth-input::placeholder {
  color: #6b7280;
}

[data-ploy-theme="dark"] .ploy-auth-error,
[data-ploy-theme="dark"].ploy-auth-container .ploy-auth-error {
  background-color: rgba(220, 38, 38, 0.1);
  border-color: rgba(220, 38, 38, 0.3);
  color: #fca5a5;
}

[data-ploy-theme="dark"] .ploy-auth-button,
[data-ploy-theme="dark"].ploy-auth-container .ploy-auth-button {
  background-color: #f9fafb;
  color: #111827;
}

[data-ploy-theme="dark"] .ploy-auth-button:hover:not(:disabled),
[data-ploy-theme="dark"].ploy-auth-container .ploy-auth-button:hover:not(:disabled) {
  background-color: #e5e7eb;
}

[data-ploy-theme="dark"] .ploy-auth-footer-text,
[data-ploy-theme="dark"].ploy-auth-container .ploy-auth-footer-text {
  color: #9ca3af;
}

[data-ploy-theme="dark"] .ploy-auth-footer-link,
[data-ploy-theme="dark"].ploy-auth-container .ploy-auth-footer-link {
  color: #f9fafb;
}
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

// Class name constants for type safety
export const styles = {
	container: "ploy-auth-container",
	card: "ploy-auth-card",
	header: "ploy-auth-header",
	title: "ploy-auth-title",
	subtitle: "ploy-auth-subtitle",
	form: "ploy-auth-form",
	field: "ploy-auth-field",
	label: "ploy-auth-label",
	input: "ploy-auth-input",
	error: "ploy-auth-error",
	button: "ploy-auth-button",
	buttonIcon: "ploy-auth-button-icon",
	footer: "ploy-auth-footer",
	footerText: "ploy-auth-footer-text",
	footerLink: "ploy-auth-footer-link",
	branding: "ploy-auth-branding",
	brandingLogo: "ploy-auth-branding-logo",
	brandingIcon: "ploy-auth-branding-icon",
	socialButtons: "ploy-auth-social-buttons",
	socialButton: "ploy-auth-social-button",
	socialIcon: "ploy-auth-social-icon",
	divider: "ploy-auth-divider",
	dividerLine: "ploy-auth-divider-line",
	dividerText: "ploy-auth-divider-text",
} as const;
