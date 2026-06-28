import crypto from "node:crypto";

// Shared with the AI/sandbox token secret so a single secret configures both.
const DEFAULT_SECRET = "ploy-ai-token-secret-key-change-in-production";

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
	const secret = process.env.PLOY_AI_TOKEN_SECRET ?? DEFAULT_SECRET;
	// HMAC-SHA256 yields 32 bytes -> a valid AES-256 key once base64-encoded.
	return crypto
		.createHmac("sha256", secret)
		.update(`next-server-actions:${projectId}`)
		.digest("base64");
}
