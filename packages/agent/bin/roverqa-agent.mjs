#!/usr/bin/env node
// Entry point of the built package. From source, use `pnpm --filter @roverqa/agent cli <command>`.
await import('../dist/cli.js');
