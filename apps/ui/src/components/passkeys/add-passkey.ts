import { toast } from "sonner";

// This function needs to be converted to a hook or used within a component
// since we can't use hooks in a standalone function
export function createAddPasskeyFunction(authClient: any) {
	return async function addPasskey() {
		try {
			const result = await authClient.passkey.addPasskey({
				authenticatorAttachment: "cross-platform",
			});

			if (result?.error) {
				toast.error("Error adding passkey", {
					description: result.error.message || "Please try again",
				});
				return;
			}

			toast.success("Passkey added", {
				description: "You can now sign in using your passkey",
			});
		} catch {
			toast.error("An unexpected error occurred");
		}
	};
}
