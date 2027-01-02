import Link from "next/link";

export default function Home() {
	return (
		<main>
			<h1>Static field guide</h1>
			<Link href="/guide/birds">Birds</Link>
			<Link href="/guide/trees">Trees</Link>
		</main>
	);
}
