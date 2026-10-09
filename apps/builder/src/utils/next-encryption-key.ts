import crypto from "node:crypto";

import { getPloyTokenSecret } from "@meetploy/shared";

// Next.js encrypts Server Action closure arguments with an AES key. When the key
// is not pinned, Next.js generates a fresh one on every build, so a request
// served by one build cannot be decrypted by another build of the same project
// (which breaks rolling updates and multi-replica deployments). We derive a
// stable AES-256 key per project from the shared server secret so every build of
// a project uses the same key, and embed it at build time via
// NEXT_SERVER_ACTIONS_ENCRYPTION_KEY.
export function deriveNextServerActionsEncryptionKey(
	projectId: string,
): string {
	// HMAC-SHA256 yields 32 bytes -> a valid AES-256 key once base64-encoded.
	return crypto
		.createHmac("sha256", getPloyTokenSecret())
		.update(`next-server-actions:${projectId}`)
		.digest("base64");
}
