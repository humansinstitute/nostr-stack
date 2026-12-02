// Serves the current Ambulando web checkout for one isolated client origin.
// Loads the web repo's own Vite config through Vite's loader, then forces:
//   - 127.0.0.1 binding (the repo default binds every interface),
//   - the run's Tower as /api proxy target (the repo default proxies to the live 127.0.0.1:3100),
//   - a run-owned Vite cache directory.
// Run with node, cwd = the run's web env directory so the repo's .env.local is never loaded.
// Usage: node web-server.mjs <webRoot> <port> <towerUrl> <cacheDir>
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const [webRoot, portText, towerUrl, cacheDir] = process.argv.slice(2);
if (!webRoot || !portText || !towerUrl || !cacheDir) throw new Error('usage: web-server.mjs <webRoot> <port> <towerUrl> <cacheDir>');
const root = resolve(webRoot);
const port = Number(portText);
const tower = new URL(towerUrl);
if (tower.hostname !== '127.0.0.1' || Number(tower.port) === 3100) throw new Error('tower target must be the run-owned loopback Tower');
if (resolve(process.cwd()) === root) throw new Error('run from the run web env directory, not the web checkout');
if (!existsSync(resolve(process.cwd(), '.env'))) throw new Error('run web env directory has no .env');

const vite = await import(pathToFileURL(resolve(root, 'node_modules/vite/dist/node/index.js')).href);
const loaded = await vite.loadConfigFromFile({ command: 'serve', mode: 'development' }, resolve(root, 'vite.config.js'), root);
if (!loaded) throw new Error('web Vite config not found');
const base = loaded.config;
const server = await vite.createServer({
  ...base,
  configFile: false,
  root,
  envDir: process.cwd(),
  cacheDir: resolve(cacheDir),
  clearScreen: false,
  server: {
    ...base.server,
    host: '127.0.0.1',
    port,
    strictPort: true,
    allowedHosts: ['127.0.0.1', 'localhost'],
    proxy: { '/api': { target: tower.origin, changeOrigin: true, secure: false, xfwd: true } },
  },
});
await server.listen();
const address = server.httpServer?.address();
if (!address || typeof address === 'string' || address.address !== '127.0.0.1') {
  await server.close();
  throw new Error(`web server is not loopback-only: ${JSON.stringify(address)}`);
}
console.log(`[enc-iso-web] ${root} on http://127.0.0.1:${address.port} (api -> ${tower.origin})`);
