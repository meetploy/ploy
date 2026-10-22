"use client";

import { useEffect, useId, useRef, useState } from "react";

import { mergeAppearance, useAuth } from "./auth-provider.js";
import { rootProps, styles, useStyles } from "./styles.js";
import { avatarUrl, displayName, initials } from "./user-display.js";

import type { UserButtonProps } from "./types.js";

/**
 * Avatar button that opens a menu with the signed-in user's name and email,
 * an optional "Manage account" link, and sign out. Renders nothing when
 * signed out.
 */
export function UserButton({
	userProfileUrl,
	afterSignOutUrl,
	className,
	theme = "auto",
	appearance,
}: UserButtonProps) {
	useStyles();

	const context = useAuth();
	const { user, signOut } = context;
	const [open, setOpen] = useState(false);
	const rootRef = useRef<HTMLDivElement>(null);
	const menuId = useId();

	useEffect(() => {
		if (!open) {
			return;
		}
		const onPointerDown = (event: PointerEvent) => {
			if (!rootRef.current?.contains(event.target as Node)) {
				setOpen(false);
			}
		};
		const onKeyDown = (event: KeyboardEvent) => {
			if (event.key === "Escape") {
				setOpen(false);
			}
		};
		document.addEventListener("pointerdown", onPointerDown);
		document.addEventListener("keydown", onKeyDown);
		return () => {
			document.removeEventListener("pointerdown", onPointerDown);
			document.removeEventListener("keydown", onKeyDown);
		};
	}, [open]);

	if (!user) {
		return null;
	}

	const name = displayName(user);
	const image = avatarUrl(user);

	return (
		<div
			ref={rootRef}
			{...rootProps(
				theme,
				mergeAppearance(context.appearance, appearance),
				`${styles.userButton} ${className ?? ""}`,
			)}
		>
			<button
				type="button"
				className={styles.avatar}
				aria-label="Open user menu"
				aria-haspopup="menu"
				aria-expanded={open}
				aria-controls={menuId}
				onClick={() => {
					setOpen((value) => !value);
				}}
			>
				{image ? <img src={image} alt="" /> : initials(user)}
			</button>
			{open && (
				<div id={menuId} role="menu" className={styles.menu}>
					<div className={styles.menuHeader}>
						{name && <div className={styles.menuName}>{name}</div>}
						<div className={styles.menuEmail}>{user.email}</div>
					</div>
					{userProfileUrl && (
						<a
							role="menuitem"
							className={styles.menuItem}
							href={userProfileUrl}
						>
							Manage account
						</a>
					)}
					<button
						type="button"
						role="menuitem"
						className={styles.menuItem}
						onClick={() => {
							setOpen(false);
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
			)}
		</div>
	);
}
