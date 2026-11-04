/** PRIVATE metadata persistence facade only. No mint/key/callback/producer or operation authority. */
export {
	executionRootTransportJournalSchema,
	assertRootTransportTransition,
	rootTransportHoldsAllocation,
} from "./execution-root-custody.js";
export type { ExecutionRootTransportJournal } from "./execution-root-custody.js";
