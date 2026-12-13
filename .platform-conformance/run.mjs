#!/usr/bin/env node
// Platform conformance kit (ADR-006 D-P6-1, OD-3). Contract: docs/spec/pipeline-adr006-p6/checks/kit-contract.md.
//   node run.mjs --manifest <platform-conformance.yaml> [--only CF-A,CF-B,...]
// stdout: `ok|FAIL CF-<ID> <case>[: reason]` lines, `#` lines, last `# summary: <n> ok, <m> FAIL`.
// exit: number of FAILs (max 100); 101 after `# error: <reason>`.
import { runKit } from "./lib/lifecycle.mjs";

const code = await runKit(process.argv.slice(2));
process.stdout.write("", () => process.exit(code));
