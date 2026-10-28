// Provide Ploy bindings, including PLOY_AUTH, during `next dev`.
if (process.env.NODE_ENV === "development") {
	const { initPloyForDev } = await import("@meetploy/nextjs");
	await initPloyForDev();
}

/** @type {import("next").NextConfig} */
const config = {
	output: "standalone",
};

export default config;
