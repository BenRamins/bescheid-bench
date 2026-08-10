import { errLine, installStreamGuards, outLine, parseArgs } from '../src/meta/cli.ts';
import { resolveConfig } from '../src/meta/config.ts';
import { resolveConsoleConfig, startConsole } from '../src/console/server.ts';

/**
 * `pnpm console` — OC-01.
 *
 * Starts the loopback-only operator console and prints its URL. `Ctrl-C`
 * closes every open connection before exiting, so no keep-alive socket keeps
 * the process alive past the signal.
 */

installStreamGuards();

try {
  const handle = await startConsole(resolveConsoleConfig(parseArgs()), resolveConfig());
  outLine(handle.url);

  const shutdown = (): void => {
    handle.server.closeAllConnections();
    handle.server.close(() => process.exit(0));
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
} catch (error) {
  errLine(error instanceof Error ? error.message : String(error));
  process.exit(1);
}
