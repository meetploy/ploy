import { createRequire as topLevelCreateRequire } from "module";

import worker from "./worker.js";

globalThis.require = topLevelCreateRequire(
	"/Users/steebchen/projects/ploy/ploy",
);

export default {
	fetch: worker.fetch,
};
