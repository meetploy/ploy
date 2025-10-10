#!/bin/bash

# Terragon Labs - Ploy Development Environment Setup
# This script sets up all dependencies and services needed for E2E testing

set -e  # Exit on any error

echo "🚀 Setting up Ploy development environment..."

pnpm install
pnpm build
pnpm run setup

echo "✅ Setup complete!"
