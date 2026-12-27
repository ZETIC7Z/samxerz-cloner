import { startWebUI } from '../src/server.js';

const port = Number(process.env.PORT) || 3000;
startWebUI({ port, hostname: 'localhost' }).catch((err) => {
  console.error('Failed to start ZE-Uncage Hub:', err);
  process.exit(1);
});
