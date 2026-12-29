#!/usr/bin/env node
/**
 * Eval harness entry point (thin wrapper around `eval/lib/run.mjs`).
 *
 *   node eval/run.mjs --help
 *   node eval/run.mjs --profile cloud --prepare --run-dir <dir> [--date YYYY-MM-DD] [--model <name>] [--tasks <json>] [--force]
 *   node eval/run.mjs --profile cloud --run-dir <dir> --score [--out <md>] [--date YYYY-MM-DD] [--tasks <json>] [--screenshots] [--no-json]
 *
 * The harness is deterministic: it never calls a model or the network. See eval/README.md.
 */

import { main } from './lib/run.mjs';

process.exitCode = await main(process.argv.slice(2));
