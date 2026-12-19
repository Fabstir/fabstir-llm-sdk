// CK1 D7: the card commands, dispatched by runCLI before the payer / private-key check and before any goal is read.
import { CardService } from './card-service';
import { runConnect, runDisconnect, CardCommandDeps } from './connect';
import { defaultCardKeyPath } from './secrets';

export const CARD_COMMANDS: Record<string, (d: CardCommandDeps) => Promise<number>> = {
  connect: (d) => runConnect(d),
  disconnect: (d) => runDisconnect(d),
};

export function isCardCommand(word: string | undefined): boolean {
  return word !== undefined && Object.hasOwn(CARD_COMMANDS, word);
}

export function cardKeyPathFrom(env: NodeJS.ProcessEnv): string {
  return env.FABSTIR_CARD_KEY_FILE || defaultCardKeyPath(env.HOME || undefined);
}

/** Run `connect` or `disconnect`; resolves with the exit code. Nothing else runs: no SDK, no RPC, no chain. */
export async function runCardCommand(command: string, rest: readonly string[], env: NodeJS.ProcessEnv): Promise<number> {
  if (rest.length > 0) {
    console.error(`${command} takes no arguments (got "${rest.join(' ')}")`);
    return 1;
  }
  if (!env.FABSTIR_CARD_SERVICE_URL) {
    console.error(`${command} needs FABSTIR_CARD_SERVICE_URL (the payment service)`);
    return 1;
  }
  let service: CardService;
  try {
    service = new CardService({ baseUrl: env.FABSTIR_CARD_SERVICE_URL });
  } catch (e: any) {
    console.error(e?.message ?? String(e));
    return 1;
  }
  return CARD_COMMANDS[command]({
    service,
    keyPath: cardKeyPathFrom(env),
    labelSetting: env.FABSTIR_DEVICE_LABEL || undefined,   // empty is unset
    out: (line) => console.log(line),
    err: (line) => console.error(line),
  });
}
