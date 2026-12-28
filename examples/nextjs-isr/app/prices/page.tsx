import { unstable_cache } from "next/cache";

// Cached data tagged `prices`: the page stays cached until
// /api/revalidate calls revalidateTag("prices").
const getPrices = unstable_cache(
	async () => ({ nonce: crypto.randomUUID(), fetchedAt: Date.now() }),
	["prices"],
	{ tags: ["prices"] },
);

export default async function PricesPage() {
	const prices = await getPrices();
	return (
		<main>
			<h1>Prices</h1>
			<p>
				Nonce: <span id="nonce">{prices.nonce}</span>
			</p>
			<p>
				Fetched at{" "}
				<span id="fetched-at">{new Date(prices.fetchedAt).toISOString()}</span>
			</p>
		</main>
	);
}
