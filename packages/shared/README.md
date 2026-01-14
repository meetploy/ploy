# @meetploy/shared

Lightweight shared utilities designed to work across all environments, including Cloudflare workerd.

## Purpose

This package contains thin, dependency-light utilities that can be safely used throughout the codebase, including in edge runtime environments like Cloudflare Workers (workerd).

## Guidelines

- Keep dependencies minimal and workerd-compatible
- No Node.js-specific APIs that are not available in workerd
- No packages with dynamic requires or complex bundling requirements
- Utilities here should be simple and focused

## What belongs here

- Type definitions and interfaces
- Simple validation functions
- URL utilities
- Health check utilities
- Trace event types

## What does NOT belong here

- File system operations (use `@meetploy/tools`)
- YAML parsing (use `@meetploy/tools`)
- Complex dependencies that may not work in workerd

For utilities with heavier dependencies that only run in Node.js environments, use `@meetploy/tools` instead.
