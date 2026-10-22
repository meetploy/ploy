interface JsonLdProps {
	id: string;
	data: Record<string, unknown>;
}

/**
 * Renders structured data for search engines and AI answer engines.
 *
 * JSON-LD has to reach the DOM as raw text — React escapes `&` in text
 * children, which corrupts URLs inside the payload — so this is the injection
 * approach Next.js documents. `<` is escaped to its unicode form so a payload
 * can never break out of the script element, and every caller passes data
 * authored in this repo rather than user input.
 */
export function JsonLd({ id, data }: JsonLdProps) {
	const json = JSON.stringify(data).replace(/</g, "\\u003c");

	return (
		<script
			id={id}
			type="application/ld+json"
			// eslint-disable-next-line @eslint-react/dom/no-dangerously-set-innerhtml -- see above: escaped, repo-authored JSON-LD
			dangerouslySetInnerHTML={{ __html: json }}
		/>
	);
}
