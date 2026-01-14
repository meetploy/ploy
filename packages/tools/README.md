# @meetploy/tools

Internal utilities for Ploy that run exclusively in Node.js environments.

## Purpose

This package contains utilities with heavier dependencies that are used internally by Ploy services. These utilities are NOT compatible with Cloudflare workerd or other edge runtimes.

## Guidelines

- Can use Node.js-specific APIs freely
- Can include packages with complex dependencies
- Should NOT be imported by code that runs in workerd (e.g., `apps/handler`)

## What belongs here

- File system operations
- YAML parsing (`ploy-config`)
- Complex parsing and validation
- Build tools and utilities

## What does NOT belong here

- Utilities needed by edge runtime code (use `@meetploy/shared`)
- Types and interfaces only (use `@meetploy/shared`)

For lightweight utilities that need to work in all environments including workerd, use `@meetploy/shared` instead.
