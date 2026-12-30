import type { ConfigService } from '@nestjs/config';
import type { OutboxMessage } from '../domain/outbox-message';

/** The relay will not deliver this message again: a handler that fails now leaves its work unfinished. */
export function isLastTry(
  message: Pick<OutboxMessage, 'attempts'>,
  config: Pick<ConfigService, 'get'>,
): boolean {
  const max = config.get<{ maxAttempts: number }>('outbox')?.maxAttempts;
  return max !== undefined && message.attempts >= max;
}
