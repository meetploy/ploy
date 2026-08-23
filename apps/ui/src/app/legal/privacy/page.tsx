import Link from "next/link";

import {
	LegalDocument,
	LegalPage,
	PlainEnglish,
} from "@/components/legal/legal-page";
import { canonical } from "@/lib/seo";

const effectiveDate = "August 23, 2026";

export default function PrivacyPage() {
	return (
		<LegalPage
			title="Privacy Policy"
			description="How Ploy collects, uses, shares, retains, and protects personal information and customer data."
		>
			<PlainEnglish
				title="Privacy in plain English"
				intro="This summary is provided for convenience and is not legally binding. The full Privacy Policy below governs."
				items={[
					{
						title: "You control your application data",
						description:
							"Your code, configuration, secrets, databases, files, traffic, logs, and end-user data remain yours. We process them to run and protect Ploy for you.",
					},
					{
						title: "We have two privacy roles",
						description:
							"We are a controller for account, billing, website, and business data, and a processor for customer data handled on your behalf.",
					},
					{
						title: "We do not sell personal information",
						description:
							"We share data only as needed to provide the service, follow your instructions, comply with law, and protect Ploy and its users.",
					},
					{
						title: "AI data goes through LLM Gateway",
						description:
							"When you use Ploy's AI features, relevant inputs and outputs are sent to LLM Gateway and the model provider needed to complete the request.",
					},
					{
						title: "You are responsible for your end users",
						description:
							"If your application collects personal data, you decide why it is processed and must provide notices, obtain any required consent, and handle privacy requests.",
					},
					{
						title: "You can request access or deletion",
						description:
							"Contact us to exercise applicable privacy rights. Some billing, security, and backup records may remain for legal or operational reasons.",
					},
				]}
			/>

			<LegalDocument>
				<h1>Privacy Policy</h1>
				<p>
					<strong>Effective Date:</strong> {effectiveDate}
					<br />
					<strong>Last Updated:</strong> {effectiveDate}
				</p>
				<p>
					Ploy, Inc. (&quot;Ploy,&quot; &quot;we,&quot; &quot;our,&quot; or
					&quot;us&quot;) provides a hosted deployment and cloud platform for
					building, deploying, and running applications, including AI agents and
					serverless workloads. This Privacy Policy explains how we collect,
					use, share, retain, and protect personal information when you use our
					websites, dashboard, APIs, command-line tools, software development
					kits, deployment infrastructure, and related services (collectively,
					the &quot;Service&quot;).
				</p>
				<p>
					This Policy is incorporated into our{" "}
					<Link href="/legal/terms">Terms of Use</Link>. Capitalized terms not
					defined here have the meaning given in the Terms.
				</p>

				<hr />
				<h2>1. Our Role: Controller and Processor</h2>
				<p>Our role depends on the information involved:</p>
				<ul>
					<li>
						<strong>Controller.</strong> We decide why and how to process
						account, billing, website, marketing, product-analytics, security,
						and business contact information. For this data, Ploy acts as the
						data controller.
					</li>
					<li>
						<strong>Processor or service provider.</strong> You decide why and
						how to process the code, content, application data, end-user data,
						and other information submitted to or processed through your
						projects (&quot;Customer Data&quot;). For this data, Ploy acts as
						your processor under the GDPR and service provider under applicable
						U.S. privacy laws.
					</li>
				</ul>
				<p>
					You are responsible for acting as the controller or business for
					Customer Data, having a lawful basis for processing it, and giving us
					lawful instructions. A signed data processing addendum or other
					written agreement controls over this Policy where it applies to
					Customer Data. Ploy does not use Customer Data to train AI models.
				</p>

				<hr />
				<h2>2. Information We Collect</h2>

				<h3>a. Account and Organization Information</h3>
				<p>
					We collect information such as your name, email address, profile
					details, authentication identifiers, organization name, team
					membership, role, preferences, and account settings. If you sign in or
					connect an account through GitHub, we receive information that GitHub
					makes available based on your authorization.
				</p>

				<h3>b. Customer Data</h3>
				<p>
					The Customer Data we process depends on the features you use and may
					include:
				</p>
				<ul>
					<li>
						Source code, repository metadata, branches, commits, build
						instructions, dependencies, and build output;
					</li>
					<li>
						Project configuration, deployment artifacts, static files, domains,
						environment variables, credentials, tokens, and secrets;
					</li>
					<li>
						Database contents, state, cache entries, files, queue messages,
						workflow inputs and results, and sandbox files or process output;
					</li>
					<li>
						Requests to and responses from deployed applications, including IP
						addresses, headers, URLs, request bodies, and other end-user data
						your application processes;
					</li>
					<li>
						Build, deployment, runtime, request, security, and diagnostic logs;
						and
					</li>
					<li>
						AI prompts, inputs, context, model selections, generated outputs,
						token usage, latency, and cost information when you use AI features.
					</li>
				</ul>

				<h3>c. Usage and Technical Information</h3>
				<p>
					We automatically collect information about how the Service is accessed
					and used, such as IP address, browser and device type, operating
					system, referring page, pages viewed, clicks, timestamps, session
					identifiers, API activity, feature usage, resource consumption,
					errors, performance, and security events.
				</p>

				<h3>d. Billing Information</h3>
				<p>
					For paid plans, we and Stripe may collect billing contact details,
					company name, billing address, tax information, subscription status,
					invoices, and transaction history. Stripe processes payment-card
					details; we do not store complete card numbers.
				</p>

				<h3>e. Communications and Support</h3>
				<p>
					We collect information you send us through email, support requests,
					feedback, surveys, community channels, or other communications,
					including contact details and the contents of your message. Do not
					send secrets or unnecessary Customer Data in support messages.
				</p>

				<h3>f. Cookies and Similar Technologies</h3>
				<p>
					We use cookies and similar technologies to authenticate users,
					preserve settings, secure the Service, understand product usage, and
					improve our websites. You can control cookies through your browser
					and, where available, our consent controls. Disabling necessary
					cookies may prevent parts of the Service from working.
				</p>

				<hr />
				<h2>3. Legal Bases for Processing in the EEA and UK</h2>
				<p>Where the GDPR or UK GDPR applies, we rely on:</p>
				<ul>
					<li>
						<strong>Contract:</strong> to create and administer accounts,
						provide the Service, process payments, and respond to support
						requests;
					</li>
					<li>
						<strong>Legitimate interests:</strong> to secure, maintain, analyze,
						and improve the Service, prevent abuse, communicate with business
						users, and establish or defend legal claims, balanced against your
						rights;
					</li>
					<li>
						<strong>Legal obligation:</strong> to keep required billing and tax
						records and respond to valid legal requests; and
					</li>
					<li>
						<strong>Consent:</strong> for optional marketing and non-essential
						cookies where required. You may withdraw consent at any time.
					</li>
				</ul>
				<p>
					When we process Customer Data as a processor, your lawful instructions
					and agreement with us govern that processing.
				</p>

				<hr />
				<h2>4. How We Use Information</h2>
				<p>We use information to:</p>
				<ul>
					<li>Provide, operate, maintain, support, and secure the Service;</li>
					<li>
						Authenticate users and manage accounts, organizations, roles,
						projects, integrations, domains, deployments, and billing;
					</li>
					<li>
						Build, deploy, host, route traffic to, and observe your
						applications;
					</li>
					<li>
						Provide databases, storage, queues, workflows, sandboxes, AI
						features, and other cloud resources you configure;
					</li>
					<li>
						Measure usage, calculate charges, enforce limits, and process
						payments;
					</li>
					<li>
						Detect, investigate, and prevent fraud, abuse, security incidents,
						and violations of our Terms;
					</li>
					<li>
						Analyze and improve the Service using account data, usage
						information, feedback, and aggregated or de-identified information;
						and
					</li>
					<li>
						Send transactional messages, security alerts, product updates,
						support responses, and permitted marketing communications.
					</li>
				</ul>
				<p>
					We do not sell personal information. We do not use Customer Data for
					advertising or to train AI models.
				</p>

				<hr />
				<h2>5. How We Share Information</h2>
				<p>We share information only as reasonably necessary with:</p>
				<ul>
					<li>
						<strong>Sub-processors and service providers.</strong> Vendors that
						help us provide hosting-related functions, source integrations,
						payments, communications, analytics, and AI features. Our
						authoritative list is the{" "}
						<Link href="/legal/sub-processors">Sub-processor List</Link>.
					</li>
					<li>
						<strong>Integrations you enable.</strong> When you connect or direct
						us to use a third-party service, we share the information necessary
						to complete your request. The third party&apos;s privacy terms
						govern its independent processing.
					</li>
					<li>
						<strong>Your organization.</strong> Organization owners and
						administrators may access member, project, usage, and billing
						information and Customer Data according to their permissions.
					</li>
					<li>
						<strong>Legal authorities and safety.</strong> We may disclose
						information when we reasonably believe it is required by law, legal
						process, or to protect the rights, safety, and security of Ploy, our
						users, or the public.
					</li>
					<li>
						<strong>Business transactions.</strong> Information may be
						transferred in connection with a merger, financing, acquisition,
						reorganization, bankruptcy, or sale of assets, subject to
						appropriate confidentiality and privacy protections.
					</li>
				</ul>

				<hr />
				<h2>6. AI Features and LLM Gateway</h2>
				<p>
					Ploy uses LLM Gateway as a sub-processor to provide AI connectivity
					for features such as application AI requests and assisted database
					queries. When you use these features, Ploy sends the prompt, input,
					relevant context, selected model, and necessary request metadata to
					LLM Gateway. LLM Gateway routes the request to an AI model provider
					and returns the output to Ploy or your application.
				</p>
				<p>
					LLM Gateway and the model providers it uses process information under
					their agreements and data-handling practices. Retention, processing
					location, and other practices may vary by model provider. You should
					not include personal, confidential, regulated, or sensitive
					information in AI requests unless you have determined that the feature
					and provider are appropriate for your use case and have a lawful basis
					to do so.
				</p>

				<hr />
				<h2>7. Your Applications and End Users</h2>
				<p>
					Ploy does not determine why your application collects or uses end-user
					personal data. You are responsible for your application&apos;s privacy
					practices, including providing notices, obtaining consent where
					required, responding to end-user requests, and configuring appropriate
					security, retention, and access controls.
				</p>
				<p>
					If an end user asks us about Customer Data controlled by you, we may
					direct the request to you. We will assist with valid requests as
					required by applicable law and our agreement with you.
				</p>

				<hr />
				<h2>8. Data Retention and Deletion</h2>
				<p>
					We keep personal information only as long as reasonably necessary for
					the purposes described in this Policy, including providing the
					Service, meeting contractual commitments, resolving disputes,
					enforcing agreements, and complying with law. Retention depends on the
					data and context:
				</p>
				<ul>
					<li>
						Account and organization data is generally kept while the account or
						organization is active and for a limited period afterward;
					</li>
					<li>
						Customer Data is kept while needed to provide the resources you
						configure and is deleted or made inaccessible following resource or
						account deletion, subject to backup cycles and legal holds;
					</li>
					<li>
						Logs, analytics, and detailed usage records may be retained for
						periods that vary by plan, product function, security need, and
						technical configuration; and
					</li>
					<li>
						Billing, tax, fraud-prevention, and legal records may be retained
						for the period required by applicable law or legitimate business
						needs.
					</li>
				</ul>
				<p>
					Deletion from active systems may not immediately remove encrypted
					backup copies. Backups are isolated, access-restricted, and
					overwritten or deleted according to our backup cycle unless
					preservation is legally required. Aggregated or de-identified
					information may be kept where it can no longer reasonably identify an
					individual.
				</p>

				<hr />
				<h2>9. Security</h2>
				<p>
					We use reasonable technical and organizational measures designed to
					protect personal information, including encryption in transit, access
					controls, authentication, service isolation, logging, monitoring, and
					security review. No system is completely secure, and we cannot
					guarantee absolute security.
				</p>
				<p>
					You are responsible for protecting your credentials and secrets,
					assigning appropriate permissions, securing your application code and
					dependencies, and maintaining backups suitable for your risk. If we
					become aware of a personal-data breach affecting you, we will notify
					you and regulators as required by applicable law.
				</p>

				<hr />
				<h2>10. Your Privacy Rights</h2>
				<p>
					Depending on where you live and subject to legal exceptions, you may
					have the right to access, correct, delete, or receive a copy of your
					personal information; object to or restrict processing; withdraw
					consent; or appeal a decision about a privacy request.
				</p>
				<p>
					To exercise a right, email{" "}
					<a href="mailto:contact@meetploy.com">contact@meetploy.com</a>. We may
					need to verify your identity and authority. We will not discriminate
					against you for exercising a privacy right. If Ploy processes your
					data on behalf of one of our customers, contact that customer first.
				</p>
				<h3>EEA, Switzerland, and UK</h3>
				<p>
					You may also lodge a complaint with your local data protection
					authority. We encourage you to contact us first so we can address your
					concern.
				</p>
				<h3>United States</h3>
				<p>
					Residents of certain U.S. states may have rights to know, access,
					delete, or correct personal information and to opt out of certain
					sales, sharing, targeted advertising, or profiling. Ploy does not sell
					personal information or share it for cross-context behavioral
					advertising. You may use an authorized agent where permitted by law.
				</p>

				<hr />
				<h2>11. International Data Transfers</h2>
				<p>
					Ploy and our sub-processors may process information in the United
					States, the European Economic Area, and other countries where we or
					they operate. Those countries may have different data-protection laws.
					Where required, we use appropriate transfer safeguards, such as
					adequacy decisions, Standard Contractual Clauses, the UK International
					Data Transfer Addendum, or another lawful mechanism.
				</p>
				<p>
					AI processing locations may depend on LLM Gateway and the model
					provider used for a request. Review the Sub-processor List and avoid
					submitting data to AI features where the available safeguards do not
					meet your requirements.
				</p>

				<hr />
				<h2>12. Children&apos;s Privacy</h2>
				<p>
					The Service is not directed to individuals under 18, and we do not
					knowingly collect personal information directly from children. If you
					believe a child has provided account information to us, contact us so
					we can take appropriate action. Customers are responsible for
					determining whether their own applications may be used by children and
					for complying with applicable children&apos;s privacy laws.
				</p>

				<hr />
				<h2>13. Changes to This Policy</h2>
				<p>
					We may update this Privacy Policy from time to time. The current
					version will be posted on this page with a revised &quot;Last
					Updated&quot; date. We will provide reasonable notice of material
					changes, such as by email or an in-product notice, before they take
					effect where required.
				</p>

				<hr />
				<h2>14. Contact Us</h2>
				<p>
					For questions, privacy requests, or concerns about this Policy,
					contact:
				</p>
				<p>
					<strong>Ploy, Inc.</strong>
					<br />
					Email: <a href="mailto:contact@meetploy.com">contact@meetploy.com</a>
					<br />
					Website: <a href="https://meetploy.com">meetploy.com</a>
				</p>
			</LegalDocument>
		</LegalPage>
	);
}

export function generateMetadata() {
	const description =
		"How Ploy collects, uses, shares, retains, and protects personal information and customer data.";

	return {
		title: "Privacy Policy | Ploy",
		description,
		alternates: { canonical: canonical("/legal/privacy") },
		openGraph: {
			title: "Privacy Policy | Ploy",
			description,
			type: "website",
		},
	};
}
