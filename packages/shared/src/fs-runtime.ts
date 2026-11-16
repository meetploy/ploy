import { initializeFileStorage } from "./fs-binding-runtime.js";

// Bound to a fixed name: a bundler may rename the function itself.

/** File Storage runtime module of the handler's and emulator's worker wrappers. */
export const FS_RUNTIME_CODE = `export const initializeFileStorage = ${initializeFileStorage.toString()};`;
