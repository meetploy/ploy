"use client";

import { useCallback, useEffect, useState } from "react";

import { mergeAppearance, useAuth } from "./auth-provider.js";
import { AppleIcon, GitHubIcon, GoogleIcon, PasskeyIcon } from "./icons.js";
import { rootProps, styles, useStyles } from "./styles.js";
import { displayName } from "./user-display.js";

import type {
	AuthProviderId,
	PloyIdentity,
	PloyPasskey,
	UserProfileProps,
} from "./types.js";
import type { FormEvent, ReactNode } from "react";

const PROVIDERS: Record<
	AuthProviderId,
	{ name: string; icon: (props: { className?: string }) => ReactNode }
> = {
	google: { name: "Google", icon: GoogleIcon },
	apple: { name: "Apple", icon: AppleIcon },
	github: { name: "GitHub", icon: GitHubIcon },
};

function formatDate(value: string | null): string {
	if (!value) {
		return "never";
	}
	const date = new Date(value);
	return Number.isNaN(date.getTime()) ? value : date.toLocaleDateString();
}

/**
 * Change the password, or set one for an account created without it. The
 * current password is asked for only when the account has one.
 */
function PasswordSection({ hasPassword }: { hasPassword: boolean }) {
	const { changePassword } = useAuth();
	const [currentPassword, setCurrentPassword] = useState("");
	const [newPassword, setNewPassword] = useState("");
	const [confirmPassword, setConfirmPassword] = useState("");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [notice, setNotice] = useState<string | null>(null);

	const handleSubmit = async (e: FormEvent) => {
		e.preventDefault();
		setError(null);
		setNotice(null);
		if (newPassword !== confirmPassword) {
			setError("The passwords do not match.");
			return;
		}
		setBusy(true);
		try {
			await changePassword({
				currentPassword: hasPassword ? currentPassword : undefined,
				newPassword,
			});
			setCurrentPassword("");
			setNewPassword("");
			setConfirmPassword("");
			setNotice(
				hasPassword
					? "Password changed. Other devices were signed out."
					: "Password set. You can now sign in with it.",
			);
		} catch (err) {
			setError(
				err instanceof Error ? err.message : "Could not change the password",
			);
		} finally {
			setBusy(false);
		}
	};

	return (
		<div className={styles.section}>
			<h2 className={styles.sectionTitle}>Password</h2>
			{!hasPassword && (
				<p className={styles.rowMeta}>
					Your account has no password yet. Set one to sign in with your email
					and password.
				</p>
			)}
			<form
				className={styles.form}
				onSubmit={(e) => {
					void handleSubmit(e);
				}}
			>
				{hasPassword && (
					<div className={styles.field}>
						<label
							htmlFor="ploy-profile-current-password"
							className={styles.label}
						>
							Current password
						</label>
						<input
							type="password"
							id="ploy-profile-current-password"
							value={currentPassword}
							onChange={(e) => {
								setCurrentPassword(e.target.value);
							}}
							required
							autoComplete="current-password"
							disabled={busy}
							className={styles.input}
						/>
					</div>
				)}
				<div className={styles.field}>
					<label htmlFor="ploy-profile-new-password" className={styles.label}>
						New password
					</label>
					<input
						type="password"
						id="ploy-profile-new-password"
						value={newPassword}
						onChange={(e) => {
							setNewPassword(e.target.value);
						}}
						required
						minLength={8}
						autoComplete="new-password"
						disabled={busy}
						className={styles.input}
					/>
				</div>
				<div className={styles.field}>
					<label
						htmlFor="ploy-profile-confirm-password"
						className={styles.label}
					>
						Confirm new password
					</label>
					<input
						type="password"
						id="ploy-profile-confirm-password"
						value={confirmPassword}
						onChange={(e) => {
							setConfirmPassword(e.target.value);
						}}
						required
						minLength={8}
						autoComplete="new-password"
						disabled={busy}
						className={styles.input}
					/>
				</div>
				{error && (
					<div className={styles.error} role="alert">
						{error}
					</div>
				)}
				{notice && (
					<div className={styles.notice} role="status">
						{notice}
					</div>
				)}
				<button type="submit" className={styles.smallButton} disabled={busy}>
					{busy
						? "Saving..."
						: hasPassword
							? "Change password"
							: "Set password"}
				</button>
			</form>
		</div>
	);
}

/**
 * Account page for the signed-in user: profile, password, connected Google,
 * Apple and GitHub accounts, passkeys, and sign out. Renders nothing when
 * signed out.
 */
export function UserProfile({
	afterSignOutUrl,
	className,
	theme = "auto",
	appearance,
}: UserProfileProps) {
	useStyles();

	const context = useAuth();
	const {
		user,
		config,
		signOut,
		signInWithProvider,
		listIdentities,
		unlinkIdentity,
		listPasskeys,
		addPasskey,
		removePasskey,
	} = context;
	const [identities, setIdentities] = useState<PloyIdentity[]>([]);
	const [passkeys, setPasskeys] = useState<PloyPasskey[]>([]);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const resolvedAppearance = mergeAppearance(context.appearance, appearance);
	const userId = user?.id;

	const refresh = useCallback(async () => {
		const [nextIdentities, nextPasskeys] = await Promise.all([
			listIdentities(),
			config?.passkey ? listPasskeys() : Promise.resolve([]),
		]);
		setIdentities(nextIdentities);
		setPasskeys(nextPasskeys);
	}, [config?.passkey, listIdentities, listPasskeys]);

	useEffect(() => {
		if (!userId) {
			return;
		}
		refresh().catch((err: unknown) => {
			setError(err instanceof Error ? err.message : "Failed to load account");
		});
	}, [userId, refresh]);

	const run = useCallback(
		async (action: () => Promise<void>) => {
			setError(null);
			setBusy(true);
			try {
				await action();
				await refresh();
			} catch (err) {
				setError(err instanceof Error ? err.message : "Something went wrong");
			} finally {
				setBusy(false);
			}
		},
		[refresh],
	);

	if (!user) {
		return null;
	}

	const linked = new Set(identities.map((identity) => identity.provider));
	const connectable = (config?.providers ?? []).filter(
		(provider) => !linked.has(provider.id),
	);
	const name = displayName(user);

	return (
		<div
			{...rootProps(
				theme,
				resolvedAppearance,
				`${styles.container} ${styles.wide} ${className ?? ""}`,
			)}
		>
			<div className={styles.card}>
				<div className={styles.section}>
					<h2 className={styles.sectionTitle}>Profile</h2>
					<div className={styles.row}>
						<div className={styles.rowMain}>
							<div>
								{name && <div className={styles.rowText}>{name}</div>}
								<div className={styles.rowText}>{user.email}</div>
								<div className={styles.rowMeta}>
									Member since {formatDate(user.createdAt)}
								</div>
							</div>
						</div>
					</div>
				</div>

				{config?.password && (
					<PasswordSection hasPassword={user.hasPassword ?? true} />
				)}

				{(identities.length > 0 || connectable.length > 0) && (
					<div className={styles.section}>
						<h2 className={styles.sectionTitle}>Connected accounts</h2>
						{identities.map((identity) => {
							const provider = PROVIDERS[identity.provider];
							const Icon = provider.icon;
							return (
								<div key={identity.id} className={styles.row}>
									<div className={styles.rowMain}>
										<Icon className={styles.socialIcon} />
										<div>
											<div className={styles.rowText}>{provider.name}</div>
											{identity.email && (
												<div className={styles.rowMeta}>{identity.email}</div>
											)}
										</div>
									</div>
									<button
										type="button"
										className={`${styles.smallButton} ${styles.danger}`}
										disabled={busy}
										onClick={() => {
											void run(() => unlinkIdentity(identity.id));
										}}
									>
										Disconnect
									</button>
								</div>
							);
						})}
						{connectable.map((provider) => {
							const Icon = PROVIDERS[provider.id].icon;
							return (
								<div key={provider.id} className={styles.row}>
									<div className={styles.rowMain}>
										<Icon className={styles.socialIcon} />
										<div className={styles.rowText}>{provider.name}</div>
									</div>
									<button
										type="button"
										className={styles.smallButton}
										disabled={busy}
										onClick={() => {
											signInWithProvider(provider.id);
										}}
									>
										Connect
									</button>
								</div>
							);
						})}
					</div>
				)}

				{config?.passkey && (
					<div className={styles.section}>
						<h2 className={styles.sectionTitle}>Passkeys</h2>
						{passkeys.length === 0 && (
							<p className={styles.rowMeta}>No passkeys yet.</p>
						)}
						{passkeys.map((passkey) => (
							<div key={passkey.id} className={styles.row}>
								<div className={styles.rowMain}>
									<PasskeyIcon className={styles.socialIcon} />
									<div>
										<div className={styles.rowText}>
											{passkey.name ?? "Passkey"}
										</div>
										<div className={styles.rowMeta}>
											Added {formatDate(passkey.createdAt)} · Last used{" "}
											{formatDate(passkey.lastUsedAt)}
										</div>
									</div>
								</div>
								<button
									type="button"
									className={`${styles.smallButton} ${styles.danger}`}
									disabled={busy}
									onClick={() => {
										void run(() => removePasskey(passkey.id));
									}}
								>
									Remove
								</button>
							</div>
						))}
						<button
							type="button"
							className={styles.socialButton}
							disabled={busy}
							onClick={() => {
								void run(() => addPasskey());
							}}
						>
							<PasskeyIcon className={styles.socialIcon} />
							<span>Add a passkey</span>
						</button>
					</div>
				)}

				{error && (
					<div className={styles.section}>
						<div className={styles.error} role="alert">
							{error}
						</div>
					</div>
				)}

				<div className={styles.section}>
					<button
						type="button"
						className={styles.button}
						disabled={busy}
						onClick={() => {
							void signOut().then(() => {
								if (afterSignOutUrl) {
									window.location.href = afterSignOutUrl;
								}
							});
						}}
					>
						Sign out
					</button>
				</div>
			</div>
		</div>
	);
}
