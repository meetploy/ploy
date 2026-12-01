"use client";

import { useAuth } from "./auth-provider.js";
import { AppleIcon, GitHubIcon, GoogleIcon, PasskeyIcon } from "./icons.js";
import { styles } from "./styles.js";

import type { AuthProviderId } from "./types.js";
import type { ReactNode } from "react";

const PROVIDER_ICONS: Record<
	AuthProviderId,
	(props: { className?: string }) => ReactNode
> = {
	google: GoogleIcon,
	apple: AppleIcon,
	github: GitHubIcon,
};

const REDIRECT_ERRORS: Record<string, string> = {
	access_denied: "Sign-in was cancelled.",
	account_exists:
		"An account with this email already exists. Sign in with your existing method first.",
	signups_disabled: "Sign-ups are disabled for this app.",
	signup_blocked: "Sign-up is not allowed for this account.",
	plus_address_not_allowed:
		"Email addresses with a plus sign (+) can't be used to sign up. Use your address without the +tag.",
	email_domain_blocked:
		"Sign-ups from this email provider aren't allowed. Use a different email address.",
	ip_blocked:
		"We couldn't create an account from this network. Try a different connection, or contact support if this keeps happening.",
	signin_blocked: "Sign-in is not allowed for this account.",
	hook_failed: "Sign-in is temporarily unavailable. Please try again.",
	email_required: "The provider did not share a verified email address.",
	invalid_state: "Your sign-in attempt expired. Please try again.",
	rate_limited: "Too many attempts. Please try again later.",
	invalid_token:
		"This sign-in link is invalid or has expired. Request a new one.",
	invalid_origin: "This request did not come from this app.",
	magic_link_disabled: "Sign-in links are not available for this app.",
};

export function describeRedirectError(code: string | null): string | null {
	if (!code) {
		return null;
	}
	return REDIRECT_ERRORS[code] ?? "Sign-in failed. Please try again.";
}

/**
 * Social provider buttons, an optional passkey button and an "or" divider
 * above the email form.
 */
export function AlternativeMethods({
	redirectTo,
	disabled,
	passkeyLabel,
	onPasskey,
	showDivider,
}: {
	redirectTo?: string;
	disabled: boolean;
	passkeyLabel?: string;
	onPasskey?: () => void;
	showDivider: boolean;
}) {
	const { config, signInWithProvider } = useAuth();
	const providers = config?.providers ?? [];
	if (providers.length === 0 && !onPasskey) {
		return null;
	}

	return (
		<>
			<div className={styles.socialButtons}>
				{providers.map((provider) => {
					const Icon = PROVIDER_ICONS[provider.id];
					return (
						<button
							key={provider.id}
							type="button"
							className={styles.socialButton}
							disabled={disabled}
							onClick={() => {
								signInWithProvider(provider.id, { redirectTo });
							}}
						>
							<Icon className={styles.socialIcon} />
							<span>{provider.name}</span>
						</button>
					);
				})}
				{onPasskey && (
					<button
						type="button"
						className={styles.socialButton}
						disabled={disabled}
						onClick={onPasskey}
					>
						<PasskeyIcon className={styles.socialIcon} />
						<span>{passkeyLabel ?? "Passkey"}</span>
					</button>
				)}
			</div>
			{showDivider && (
				<div className={styles.divider}>
					<div className={styles.dividerLine} />
					<span className={styles.dividerText}>or</span>
				</div>
			)}
		</>
	);
}
