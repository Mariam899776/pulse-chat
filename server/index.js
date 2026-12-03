const path = require('path');
const fs = require('fs');
const { createApp } = require('./app');

const port = Number(process.env.PORT) || 3000;
const dataDir = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
fs.mkdirSync(dataDir, { recursive: true });

const { server, close } = createApp({ dbFile: path.join(dataDir, 'chat.db') });
server.listen(port, '0.0.0.0', () => console.log(`Pulse listening on :${port}, data in ${dataDir}`));

for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => close().then(() => process.exit(0)));
