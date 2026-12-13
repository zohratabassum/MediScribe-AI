import { createApp } from './server.js';

const { app, config } = await createApp({
  LOCAL_FINALE: 'true',
  DEMO_MODE: 'true',
  DB_PATH: process.env.FINALE_DB_PATH || 'data/finale-demo.db',
  PORT: process.env.FINALE_PORT || '4389'
});
app.listen(config.port, '127.0.0.1', () => {
  console.log('Synthetic demo at http://127.0.0.1:' + config.port);
});
