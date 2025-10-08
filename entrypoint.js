import { createRequire as topLevelCreateRequire } from "module";

globalThis.require = topLevelCreateRequire("/Users/steebchen/projects/doku/doku");


import worker from './worker.js'

export default {
	fetch: worker.fetch,
}
