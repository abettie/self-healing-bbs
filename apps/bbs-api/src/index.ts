import { handle } from '@hono/aws-lambda';
import { createLogger } from '@self-healing-bbs/shared';
import { createApp } from './app';

export const handler = handle(createApp({ logger: createLogger('bbs-api') }));
