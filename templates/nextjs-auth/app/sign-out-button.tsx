"use client";

const authUrl = process.env.NEXT_PUBLIC_PLOY_AUTH_URL ?? "/_ploy/auth";

export function SignOutButton() {
	return (
		<button
			type="button"
			className="button"
			onClick={() => {
				void fetch(`${authUrl}/signout`, {
					method: "POST",
					credentials: "include",
				}).finally(() => {
					window.location.assign("/");
				});
			}}
		>
			Sign out
		</button>
	);
}
