export default async function Error({
	searchParams,
}: {
	searchParams: Promise<Record<string, string>>;
}) {
	const params = await searchParams;
	const date = new Date();
	date.setFullYear(date.getFullYear() + 1);

	if (params["error"]) {
		// @ts-ignore
		throw new Error("This is a test error.");
	}

	return <h1>sup</h1>;
}
