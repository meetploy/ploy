import { LegalDocument, LegalPage } from "@/components/legal/legal-page";
import { canonical } from "@/lib/seo";

const version = "2026-08-23";

export default function SubProcessorsPage() {
	return (
		<LegalPage
			title="Sub-processor List"
			description="The third parties Ploy engages to process personal data when providing the hosted Service."
		>
			<LegalDocument>
				<h1>Sub-processor List</h1>
				<p>
					<strong>Version:</strong> {version}
					<br />
					<strong>Last Updated:</strong> August 23, 2026
				</p>
				<p>
					This page is the authoritative list of third parties Ploy, Inc.
					engages to process personal data on behalf of customers when providing
					the hosted Ploy Service. It is referenced by our Privacy Policy and
					any applicable data processing addendum.
				</p>
				<p>
					A sub-processor receives only the information reasonably necessary for
					the purpose described below. We require sub-processors to protect the
					data they process through written data-protection and confidentiality
					terms. Not every sub-processor receives data from every customer; some
					apply only when you use a particular feature.
				</p>

				<hr />
				<h2>1. Sub-processors</h2>
				<div className="not-prose overflow-x-auto">
					<table className="w-full min-w-[760px] border-collapse text-left text-sm">
						<thead>
							<tr className="border-b border-border">
								<th className="px-3 py-3 font-semibold">Sub-processor</th>
								<th className="px-3 py-3 font-semibold">Purpose</th>
								<th className="px-3 py-3 font-semibold">Data processed</th>
								<th className="px-3 py-3 font-semibold">
									Primary processing location
								</th>
							</tr>
						</thead>
						<tbody className="divide-y divide-border text-muted-foreground">
							<tr>
								<td className="px-3 py-4 align-top font-medium text-foreground">
									<a
										href="https://llmgateway.io/legal/privacy"
										target="_blank"
										rel="noreferrer"
										className="underline underline-offset-4"
									>
										LLM Gateway / Polar Lights LLC
									</a>
								</td>
								<td className="px-3 py-4 align-top">
									AI gateway, model routing, and inference
								</td>
								<td className="px-3 py-4 align-top">
									AI prompts, inputs, context, generated outputs, model
									selection, and request metadata such as token usage, latency,
									and cost
								</td>
								<td className="px-3 py-4 align-top">
									European Union, United States, and locations used by the model
									provider serving the request
								</td>
							</tr>
							<tr>
								<td className="px-3 py-4 align-top font-medium text-foreground">
									<a
										href="https://docs.github.com/en/site-policy/privacy-policies/github-general-privacy-statement"
										target="_blank"
										rel="noreferrer"
										className="underline underline-offset-4"
									>
										GitHub, Inc.
									</a>
								</td>
								<td className="px-3 py-4 align-top">
									Authentication, source repository integration, webhooks, and
									software distribution
								</td>
								<td className="px-3 py-4 align-top">
									Name, username, email, account identifiers, repository
									metadata, source code and commit information you authorize
									Ploy to access
								</td>
								<td className="px-3 py-4 align-top">
									United States and other locations described by GitHub
								</td>
							</tr>
							<tr>
								<td className="px-3 py-4 align-top font-medium text-foreground">
									<a
										href="https://stripe.com/privacy"
										target="_blank"
										rel="noreferrer"
										className="underline underline-offset-4"
									>
										Stripe, Inc.
									</a>
								</td>
								<td className="px-3 py-4 align-top">
									Payment, subscription, invoice, tax, and fraud processing
								</td>
								<td className="px-3 py-4 align-top">
									Name, email, billing address, company and tax information,
									payment-method details, subscription status, and transaction
									history
								</td>
								<td className="px-3 py-4 align-top">
									United States, European Union, and other locations described
									by Stripe
								</td>
							</tr>
							<tr>
								<td className="px-3 py-4 align-top font-medium text-foreground">
									<a
										href="https://posthog.com/privacy"
										target="_blank"
										rel="noreferrer"
										className="underline underline-offset-4"
									>
										PostHog, Inc.
									</a>
								</td>
								<td className="px-3 py-4 align-top">
									Product analytics, website analytics, and feature measurement
								</td>
								<td className="px-3 py-4 align-top">
									Account identifiers, email, IP address, browser and device
									data, page views, clicks, product events, and usage patterns
								</td>
								<td className="px-3 py-4 align-top">United States</td>
							</tr>
							<tr>
								<td className="px-3 py-4 align-top font-medium text-foreground">
									<a
										href="https://www.brevo.com/legal/privacypolicy/"
										target="_blank"
										rel="noreferrer"
										className="underline underline-offset-4"
									>
										Brevo / Sendinblue SAS
									</a>
								</td>
								<td className="px-3 py-4 align-top">
									Contact management and permitted product or marketing email
								</td>
								<td className="px-3 py-4 align-top">
									Name, email address, contact status, list membership, and
									email engagement information
								</td>
								<td className="px-3 py-4 align-top">
									European Union and other locations described by Brevo
								</td>
							</tr>
						</tbody>
					</table>
				</div>
				<p>
					We do not engage sub-processors to sell personal information or for
					cross-context behavioral advertising.
				</p>

				<hr />
				<h2>2. LLM Gateway and AI Providers</h2>
				<p>
					LLM Gateway processes data only when you or a Ploy feature makes an AI
					request. It routes the request to a model provider capable of serving
					the selected model. Those providers are part of LLM Gateway&apos;s own
					sub-processor chain; Ploy does not maintain a separate provider
					catalogue.
				</p>
				<p>
					Model providers may differ in retention, training, geographic
					location, and security and compliance posture. Do not send personal,
					regulated, or sensitive information through AI features unless your
					organization has confirmed that the selected model and available
					safeguards are suitable. For current details, review LLM
					Gateway&apos;s{" "}
					<a href="https://llmgateway.io/legal/privacy">Privacy Policy</a> and{" "}
					<a href="https://llmgateway.io/legal/sub-processors">
						Sub-processor List
					</a>
					.
				</p>

				<hr />
				<h2>3. Customer-Directed and Self-Hosted Services</h2>
				<p>
					This list does not include services that you connect to Ploy using
					your own account or credentials, or providers you select for a
					self-hosted Ploy installation. In those cases, you engage and
					configure the provider directly and are responsible for its terms and
					data practices.
				</p>

				<hr />
				<h2>4. Changes to This List</h2>
				<p>
					We may update this list as the Service changes. Where required by an
					applicable agreement or data-protection law, we will give customers at
					least 30 days&apos; notice before a new sub-processor begins
					processing Customer Data. Notice may be provided by email, through the
					Service, or by updating this page.
				</p>
				<p>
					If you object to a new sub-processor on reasonable data-protection
					grounds, email us during the notice period. We will work with you in
					good faith to provide a commercially reasonable alternative where
					feasible. If no alternative is available, you may stop using the
					affected feature or terminate the affected Service subject to your
					agreement with us.
				</p>

				<hr />
				<h2>5. International Transfers</h2>
				<p>
					Sub-processors may process personal data outside the EEA, Switzerland,
					or the UK. Where required, we use appropriate safeguards such as an
					adequacy decision, Standard Contractual Clauses, the UK International
					Data Transfer Addendum, or another lawful transfer mechanism. For AI
					requests, the transfer location and safeguard may also depend on LLM
					Gateway&apos;s downstream model provider.
				</p>

				<hr />
				<h2>6. Contact</h2>
				<p>
					For questions about this list, data processing terms, or a
					sub-processor objection, email{" "}
					<a href="mailto:contact@meetploy.com">contact@meetploy.com</a>.
				</p>
			</LegalDocument>
		</LegalPage>
	);
}

export function generateMetadata() {
	const description =
		"The third parties Ploy engages to process personal data when providing the hosted Service.";

	return {
		title: "Sub-processors | Ploy",
		description,
		alternates: { canonical: canonical("/legal/sub-processors") },
		openGraph: {
			title: "Sub-processors | Ploy",
			description,
			type: "website",
		},
	};
}
