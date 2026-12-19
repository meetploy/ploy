import Link from "next/link";

export default function Home() {
	return (
		<main>
			<h1>Next.js ISR Example</h1>
			<ul>
				<li>
					<Link href="/time">Time-based ISR</Link>
				</li>
				<li>
					<Link href="/prices">Tagged data</Link>
				</li>
				<li>
					<Link href="/pages-isr">Pages Router ISR</Link>
				</li>
				<li>
					<Link href="/static">Static page</Link>
				</li>
			</ul>
		</main>
	);
}
