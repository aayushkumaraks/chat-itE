// File: server/index.ts
import { createSignalingServer } from './signalingServer';

const port = Number(process.env.PORT || 9000);
const host = process.env.HOST || '0.0.0.0';

createSignalingServer(port, host)
  .then((handle) => {
    console.log(`chat-itE signaling & E2EE relay server listening on ${handle.url}`);
    const shutdown = async () => {
      console.log('Shutting down signaling server...');
      await handle.close();
      process.exit(0);
    };
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
  })
  .catch((err) => {
    console.error('Failed to start signaling server:', err);
    process.exit(1);
  });
