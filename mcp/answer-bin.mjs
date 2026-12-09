#!/usr/bin/env node
// Runs the SPEC-006 answer MCP server through tsx (a devDependency: run `npm install` once).
import { register } from 'tsx/esm/api';

register();
const { main } = await import('./ai-answer-mcp.ts');
await main();
