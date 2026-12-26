/**
 * Requests an app sends to the public AI gateway. Whether they may be named is
 * known once the gateway has read the project of their token.
 */
export const undecidedRequests = {
	undecidedPaths: ["/ai/"],
	isPublic: true,
} as const;
