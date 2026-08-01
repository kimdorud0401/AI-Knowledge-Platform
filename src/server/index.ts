import { createApp } from './app.js';
import { config } from './config.js';
import { seedIfEmpty } from './seed.js';

await seedIfEmpty();

const app = createApp();
app.listen(config.port, () => {
  console.log(`PAIKP server listening on http://localhost:${config.port}`);
});
