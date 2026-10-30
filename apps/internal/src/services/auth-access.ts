export function canUseProductionAuth(
	deployment:
		| { branch?: string | null; sourceVerified?: boolean }
		| null
		| undefined,
	defaultBranch: string | null | undefined,
	binding:
		| { schemaReady: boolean; previewsEnabled: boolean }
		| null
		| undefined,
): boolean {
	if (!defaultBranch || !deployment?.branch || !binding?.schemaReady) {
		return false;
	}
	return (
		deployment.branch === defaultBranch ||
		(deployment.sourceVerified === true && binding.previewsEnabled)
	);
}
