export function generateStaticParams() {
	return [{ topic: "birds" }, { topic: "trees" }];
}

export default async function Guide({
	params,
}: {
	params: Promise<{ topic: string }>;
}) {
	const { topic } = await params;
	return <h1>{`Field notes on ${topic}`}</h1>;
}
