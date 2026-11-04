/** Freeze public identity without caching or exposing a revocable signing key. */
export function snapshotExecutionRequestSigner<
	T extends { privateKey: string },
>(signer: T): Readonly<T> {
	const identity = Object.fromEntries(
		Object.keys(signer)
			.filter((key) => key !== "privateKey")
			.map((key) => [key, Reflect.get(signer, key)]),
	);
	return Object.freeze(
		Object.defineProperty(identity, "privateKey", {
			enumerable: false,
			get: () => signer.privateKey,
		}),
	) as Readonly<T>;
}
