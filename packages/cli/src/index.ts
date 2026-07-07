#!/usr/bin/env -S node --disable-warning=ExperimentalWarning
// Release 2026-05b
import { createProgram, stripArgsSeparator } from "./program.js";

void createProgram()
	.parseAsync(stripArgsSeparator(process.argv))
	.catch((error: unknown) => {
		console.error(error);
		process.exit(1);
	});
