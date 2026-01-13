"use client";

import { autocompletion } from "@codemirror/autocomplete";
import { defaultKeymap, history, historyKeymap } from "@codemirror/commands";
import { SQLite, sql } from "@codemirror/lang-sql";
import {
	bracketMatching,
	foldGutter,
	indentOnInput,
	syntaxHighlighting,
	defaultHighlightStyle,
} from "@codemirror/language";
import { Compartment, EditorState } from "@codemirror/state";
import {
	EditorView,
	drawSelection,
	dropCursor,
	highlightActiveLine,
	highlightActiveLineGutter,
	keymap,
	lineNumbers,
} from "@codemirror/view";
import { useCallback, useEffect, useMemo, useRef } from "react";

interface Column {
	name: string;
	type: string;
	notNull: boolean;
	primaryKey: boolean;
}

interface TableSchema {
	name: string;
	columns: Column[];
}

interface SqlCodeMirrorProps {
	value: string;
	onChange: (value: string) => void;
	onExecute?: () => void;
	schema?: TableSchema[];
	placeholder?: string;
	className?: string;
}

// Compartments for dynamic reconfiguration
const sqlCompartment = new Compartment();
const executeKeymapCompartment = new Compartment();

export function SqlCodeMirror({
	value,
	onChange,
	onExecute,
	schema = [],
	placeholder = "SELECT * FROM users LIMIT 10;",
	className,
}: SqlCodeMirrorProps) {
	const editorRef = useRef<HTMLDivElement>(null);
	const viewRef = useRef<EditorView | null>(null);
	const onChangeRef = useRef(onChange);
	const onExecuteRef = useRef(onExecute);

	// Keep refs updated
	useEffect(() => {
		onChangeRef.current = onChange;
	}, [onChange]);

	useEffect(() => {
		onExecuteRef.current = onExecute;
	}, [onExecute]);

	// Build schema object for CodeMirror SQL autocomplete
	const schemaConfig = useMemo(() => {
		const schemaObj: Record<string, string[]> = {};
		for (const table of schema) {
			// Filter out internal litestream tables
			if (!table.name.startsWith("_litestream_")) {
				schemaObj[table.name] = table.columns.map((col) => col.name);
			}
		}
		return schemaObj;
	}, [schema]);

	// Initialize editor
	useEffect(() => {
		if (!editorRef.current) {
			return;
		}

		const state = EditorState.create({
			doc: value,
			extensions: [
				lineNumbers(),
				highlightActiveLineGutter(),
				highlightActiveLine(),
				history(),
				foldGutter(),
				drawSelection(),
				dropCursor(),
				indentOnInput(),
				bracketMatching(),
				syntaxHighlighting(defaultHighlightStyle, { fallback: true }),
				autocompletion({
					defaultKeymap: true,
				}),
				sqlCompartment.of(
					sql({
						dialect: SQLite,
						schema: schemaConfig,
						upperCaseKeywords: true,
					}),
				),
				keymap.of([...defaultKeymap, ...historyKeymap]),
				executeKeymapCompartment.of(
					keymap.of([
						{
							key: "Mod-Enter",
							run: () => {
								onExecuteRef.current?.();
								return true;
							},
						},
					]),
				),
				EditorView.updateListener.of((update) => {
					if (update.docChanged) {
						onChangeRef.current(update.state.doc.toString());
					}
				}),
				EditorView.theme({
					"&": {
						height: "200px",
						fontSize: "14px",
					},
					".cm-scroller": {
						overflow: "auto",
						fontFamily:
							'ui-monospace, SFMono-Regular, "SF Mono", Menlo, Monaco, Consolas, "Liberation Mono", "Courier New", monospace',
					},
					".cm-content": {
						caretColor: "var(--foreground)",
					},
					"&.cm-focused .cm-cursor": {
						borderLeftColor: "var(--foreground)",
					},
					"&.cm-focused .cm-selectionBackground, ::selection": {
						backgroundColor: "var(--accent)",
					},
					".cm-gutters": {
						backgroundColor: "var(--muted)",
						color: "var(--muted-foreground)",
						border: "none",
						borderRight: "1px solid var(--border)",
					},
					".cm-activeLineGutter": {
						backgroundColor: "var(--accent)",
					},
					".cm-activeLine": {
						backgroundColor:
							"color-mix(in srgb, var(--accent) 50%, transparent)",
					},
					".cm-tooltip.cm-tooltip-autocomplete": {
						backgroundColor: "var(--popover)",
						border: "1px solid var(--border)",
						borderRadius: "6px",
						boxShadow: "var(--shadow)",
					},
					".cm-tooltip.cm-tooltip-autocomplete > ul": {
						fontFamily:
							'ui-monospace, SFMono-Regular, "SF Mono", Menlo, Monaco, Consolas, monospace',
						fontSize: "13px",
					},
					".cm-tooltip.cm-tooltip-autocomplete > ul > li": {
						padding: "4px 8px",
					},
					".cm-tooltip.cm-tooltip-autocomplete > ul > li[aria-selected]": {
						backgroundColor: "var(--accent)",
						color: "var(--accent-foreground)",
					},
					".cm-placeholder": {
						color: "var(--muted-foreground)",
					},
				}),
				EditorView.contentAttributes.of({
					"aria-label": "SQL Editor",
				}),
			],
		});

		const view = new EditorView({
			state,
			parent: editorRef.current,
		});

		viewRef.current = view;

		return () => {
			view.destroy();
			viewRef.current = null;
		};
		// Only run on mount - schemaConfig is handled by the reconfigure effect
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, []);

	// Update SQL extension when schema changes
	useEffect(() => {
		const view = viewRef.current;
		if (!view) {
			return;
		}

		view.dispatch({
			effects: sqlCompartment.reconfigure(
				sql({
					dialect: SQLite,
					schema: schemaConfig,
					upperCaseKeywords: true,
				}),
			),
		});
	}, [schemaConfig]);

	// Sync external value changes
	useEffect(() => {
		const view = viewRef.current;
		if (!view) {
			return;
		}

		const currentValue = view.state.doc.toString();
		if (value !== currentValue) {
			view.dispatch({
				changes: {
					from: 0,
					to: currentValue.length,
					insert: value,
				},
			});
		}
	}, [value]);

	// Method to insert text at cursor (exposed via ref or callback)
	const insertText = useCallback((text: string) => {
		const view = viewRef.current;
		if (!view) {
			return;
		}

		const { from, to } = view.state.selection.main;
		view.dispatch({
			changes: { from, to, insert: text },
			selection: { anchor: from + text.length },
		});
		view.focus();
	}, []);

	// Expose insertText via a data attribute for parent to access
	useEffect(() => {
		if (editorRef.current) {
			(
				editorRef.current as HTMLDivElement & { insertText?: typeof insertText }
			).insertText = insertText;
		}
	}, [insertText]);

	return (
		<div
			ref={editorRef}
			className={`overflow-hidden rounded-md border bg-background ${className ?? ""}`}
			data-placeholder={placeholder}
		/>
	);
}
