import { posix } from "node:path";

/** Pure provider acknowledgement check: never retain or reflect provider data/errors. */
export function isBoatFileWriteAck(
	value: unknown,
	path: string,
	encoding: "base64" | "utf8",
	content: string,
): boolean {
	try {
		if (
			!value ||
			typeof value !== "object" ||
			Array.isArray(value) ||
			(Object.getPrototypeOf(value) !== Object.prototype &&
				Object.getPrototypeOf(value) !== null)
		) {
			return false;
		}
		const fields = Object.getOwnPropertyDescriptors(value);
		const read = (key: string): unknown =>
			fields[key] && Object.hasOwn(fields[key], "value")
				? fields[key].value
				: undefined;
		const size = read("size");
		const homePath = posix.resolve("/home/user", path);
		return (
			read("ok") === true &&
			read("success") === true &&
			read("type") === "file.written" &&
			// Boat normalizes dot segments and acknowledges paths relative to /home/user.
			(read("path") === path ||
				(homePath.startsWith("/home/user/") &&
					read("path") === homePath.slice("/home/user/".length))) &&
			read("encoding") === encoding &&
			typeof size === "number" &&
			Number.isSafeInteger(size) &&
			size >= 0 &&
			size === Buffer.byteLength(content, encoding)
		);
	} catch {
		return false;
	}
}
