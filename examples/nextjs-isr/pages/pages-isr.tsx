import type { GetStaticProps } from "next";

interface Props {
	nonce: string;
	renderedAt: string;
}

export const getStaticProps: GetStaticProps<Props> = async () => ({
	props: { nonce: crypto.randomUUID(), renderedAt: new Date().toISOString() },
	// Long enough that only /api/revalidate-pages changes it during a test.
	revalidate: 3600,
});

export default function PagesIsr({ nonce, renderedAt }: Props) {
	return (
		<main>
			<h1>Pages Router ISR</h1>
			<p>
				Nonce: <span id="nonce">{nonce}</span>
			</p>
			<p>
				Rendered at <span id="rendered-at">{renderedAt}</span>
			</p>
		</main>
	);
}
