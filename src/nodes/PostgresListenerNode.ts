import * as pg from 'pg';
import format from 'pg-format';
import { getREDNodes } from '../lib/red';
import type { PostgresListenerNodeConfig } from '../lib/types';

export function PostgresListenerNode(this: any, config: PostgresListenerNodeConfig) {
  const RED = getREDNodes();
  const node = this;
  RED.createNode(node, config);
  node.config = RED.getNode(config.PostgresDBNode);

  if (!config.channel) {
    node.status({ fill: 'red', shape: 'ring', text: 'Channel is required' });
    return;
  }

  if (!node.config || !node.config.pgPool) {
    node.status({ fill: 'red', shape: 'ring', text: 'Database config missing' });
    return;
  }

  const safeChannel = format('%I', config.channel);
  let listenerClient: pg.Client | null = null;
  let closed = false;

  const parseNotifyJson = config.parseNotifyJson === undefined || config.parseNotifyJson === true || config.parseNotifyJson === 'true';

  function buildClientConfig(): any {
    // Extract connection params from the pool's internal state
    const pool: any = node.config.pgPool;
    const opts: any = pool?.options || {};
    return {
      host: opts.host,
      port: opts.port,
      database: opts.database,
      user: opts.user,
      password: opts.password,
      ssl: opts.ssl,
      connectionString: opts.connectionString
    };
  }

  async function listenLoop(): Promise<void> {
    let attempt = 0;

    while (!closed) {
      try {
        listenerClient = new pg.Client(buildClientConfig());
        await listenerClient.connect();

        const notificationHandler = (msg: pg.Notification) => {
          node.log(`NOTIFY received on channel '${msg.channel}': ${msg.payload}`);
          let payload: any = msg.payload;
          if (parseNotifyJson) {
            try { payload = JSON.parse(msg.payload || ''); } catch { /* fall through to raw string */ }
          }
          node.send({ channel: msg.channel, payload, _original: msg.payload });
        };

        // Register handler before LISTEN so we don't miss rapid-fire events
        listenerClient.on('notification', notificationHandler);

        await listenerClient.query(`LISTEN ${safeChannel}`);
        attempt = 0;

        node.status({ fill: 'green', shape: 'ring', text: `listening on ${config.channel}` });

        await new Promise<void>((_, reject) => {
          listenerClient!.on('error', reject);
          listenerClient!.on('end', reject);
        });
      } catch {
        if (closed) break;

        const delay = Math.min(30000, 500 * Math.pow(2, attempt)) * Math.random();
        attempt++;

        node.status({ fill: 'yellow', shape: 'ring', text: `reconnecting (attempt ${attempt})` });

        if (listenerClient) {
          try { listenerClient.end(); } catch { /* best-effort */ }
          listenerClient = null;
        }
        await new Promise(resolve => setTimeout(resolve, delay));
      }
    }

    node.status({ fill: 'red', shape: 'ring', text: 'disconnected' });
  }

  listenLoop().catch((err: any) => {
    node.error(`Listener loop fatal error: ${err.message}`);
  });

  node.on('close', async () => {
    closed = true;
    if (listenerClient) {
      try {
        await listenerClient.query(`UNLISTEN ${safeChannel}`);
      } catch (e: any) {
        node.warn(`Error during UNLISTEN: ${e.message}`);
      }
      try {
        listenerClient.end();
      } catch (e: any) {
        node.warn(`Error closing listener client: ${e.message}`);
      }
      listenerClient = null;
    }
    node.status({});
  });
}
