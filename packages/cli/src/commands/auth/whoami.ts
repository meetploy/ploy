/* eslint-disable no-console */
import { ApiClientError, getApiClient } from "@/lib/api-client.js";
import { getApiUrl } from "@/lib/config.js";

export async function whoamiCommand(
	options: { json?: boolean } = {},
): Promise<void> {
	let issuer: URL;
	try {
		issuer = new URL(await getApiUrl());
	} catch {
		throw new Error("Identity verification requires a valid trusted API URL");
	}
	const loopback = ["127.0.0.1", "localhost", "[::1]"].includes(
		issuer.hostname,
	);
	if (
		issuer.username ||
		issuer.password ||
		issuer.search ||
		issuer.hash ||
		(issuer.protocol !== "https:" && !(issuer.protocol === "http:" && loopback))
	) {
		throw new Error(
			"Identity verification requires a trusted HTTPS API URL (HTTP only for loopback)",
		);
	}
	const client = await getApiClient();
	let result;
	try {
		result = await client.GET("/user/me", { redirect: "error" });
	} catch {
		throw new Error("Unable to verify the current Ploy identity");
	}
	if (
		result.error ||
		!result.data ||
		typeof result.data.user?.id !== "string" ||
		!/^[A-Za-z0-9_-]{1,256}$/.test(result.data.user.id)
	) {
		throw new ApiClientError(
			"Unable to verify the current Ploy identity",
			result.response.status,
		);
	}
	const identity = {
		issuer: issuer.toString().replace(/\/$/, ""),
		subject: result.data.user.id,
	};
	console.log(
		options.json
			? JSON.stringify(identity)
			: `Issuer: ${identity.issuer}\nSubject: ${identity.subject}`,
	);
}
