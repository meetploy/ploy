import type { PloyUser } from "./types.js";

export function displayName(user: PloyUser): string | null {
	const name = user.metadata?.name;
	return typeof name === "string" && name.trim() ? name.trim() : null;
}

export function avatarUrl(user: PloyUser): string | null {
	const image = user.metadata?.image;
	return typeof image === "string" && /^https:\/\//.test(image) ? image : null;
}

export function initials(user: PloyUser): string {
	const name = displayName(user);
	const source = name ?? user.email;
	const parts = source.split(/[\s@._-]+/).filter(Boolean);
	return (
		(parts[0]?.[0] ?? "") + (name ? (parts[1]?.[0] ?? "") : "")
	).toUpperCase();
}
