#!/usr/bin/env node
import { USAGE, parseCliArgs } from './args.js';
import { runCancel } from './commands/cancel.js';
import { runQuote } from './commands/quote.js';
import { runMarketMaker } from './commands/run.js';
import { runStatus } from './commands/status.js';
import { loadDotEnv } from './hyperliquid.js';

async function main(): Promise<void> {
  loadDotEnv();
  const parsed = parseCliArgs(process.argv.slice(2));
  switch (parsed.command) {
    case 'help':
      console.log(USAGE);
      return;
    case 'quote':
      await runQuote(parsed.options);
      return;
    case 'run':
      await runMarketMaker(parsed.options);
      return;
    case 'status':
      await runStatus(parsed.options);
      return;
    case 'cancel':
      await runCancel(parsed.options);
      return;
  }
}

main().catch((error: unknown) => {
  console.error('Error: ' + (error instanceof Error ? error.message : String(error)));
  process.exitCode = 1;
});
