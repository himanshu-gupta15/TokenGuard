/** Runs the mock provider as a standalone server: `npm run mock` (port from MOCK_PORT, default 9090). */
import { createLogger } from '../../logger.js';
import { startMockProvider } from './server.js';

const port = Number(process.env.MOCK_PORT ?? 9090);
const host = process.env.MOCK_HOST ?? '0.0.0.0';
const logger = createLogger({ level: 'info' });

const mock = await startMockProvider(port, host);
logger.info({ url: mock.url }, 'mock provider listening');

const stop = () => {
  void mock.close().then(() => process.exit(0));
};
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
