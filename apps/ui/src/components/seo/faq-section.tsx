import { JsonLd } from "@/components/seo/json-ld";
import { faqPage } from "@/lib/seo";

import type { FaqItem } from "@/lib/faq";

interface FaqSectionProps {
	/** Unique id for the JSON-LD script element. */
	id: string;
	items: FaqItem[];
	title?: string;
}

/**
 * Server-rendered FAQ with matching FAQPage structured data. Questions and
 * answers are plain text in the HTML, so crawlers and answer engines read them
 * without running JavaScript.
 */
export function FaqSection({
	id,
	items,
	title = "Frequently asked questions",
}: FaqSectionProps) {
	if (items.length === 0) {
		return null;
	}

	return (
		<>
			<JsonLd id={id} data={faqPage(items)} />
			<h2 className="mb-6 text-2xl font-bold tracking-tight text-foreground">
				{title}
			</h2>
			<dl className="space-y-6">
				{items.map((item) => (
					<div key={item.question}>
						<dt className="mb-2 font-semibold text-foreground">
							{item.question}
						</dt>
						<dd className="leading-relaxed text-muted-foreground">
							{item.answer}
						</dd>
					</div>
				))}
			</dl>
		</>
	);
}
