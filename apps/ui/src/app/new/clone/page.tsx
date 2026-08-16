import { DeployButtonClient } from "@/components/deploy-button/deploy-button-client";
import { noindexMetadata } from "@/lib/seo";

export const metadata = noindexMetadata("Deploy a template");

export default function DeployTemplatePage() {
	return <DeployButtonClient />;
}
