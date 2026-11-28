import { copyFile, mkdir, readFile } from 'node:fs/promises';
import { build } from 'esbuild';

const output = 'dist/server/index.js';
const browser = await build({
  entryPoints: ['src/app.js'],
  bundle: true,
  format: 'esm',
  target: 'es2022',
  minify: true,
  write: false,
});

const assets = {};
async function addAsset(route, source, type, binary = false) {
  const content = await readFile(source);
  assets[route] = { body: content.toString(binary ? 'base64' : 'utf8'), type, binary };
}

await Promise.all([
  addAsset('/index.html', 'index.html', 'text/html; charset=utf-8'),
  addAsset('/assets/style.css', 'src/style.css', 'text/css; charset=utf-8'),
  addAsset('/assets/dm-sans.woff2', 'node_modules/@fontsource-variable/dm-sans/files/dm-sans-latin-wght-normal.woff2', 'font/woff2', true),
  ...['idle', 'listening', 'speaking'].map(state => {
    const name = `robot-${state}.webp`;
    return addAsset(`/assets/${name}`, `assets/${name}`, 'image/webp', true);
  }),
]);
assets['/assets/app.js'] = { body: browser.outputFiles[0].text, type: 'text/javascript; charset=utf-8' };

const regular = ['list', 'users', 'house', 'calendar-check', 'shopping-cart-simple'];
const white = ['microphone', 'speaker-high', 'check'];
await Promise.all([...regular, ...white].map(async icon => {
  const source = await readFile(`node_modules/@phosphor-icons/core/assets/regular/${icon}.svg`, 'utf8');
  const fill = white.includes(icon) ? '#fff' : '#302039';
  const body = source.replace(/fill="[^"]*"/, `fill="${fill}"`);
  assets[`/icons/${icon}.svg`] = { body, type: 'image/svg+xml' };
}));

await build({
  entryPoints: ['src/worker.js'],
  bundle: true,
  format: 'esm',
  target: 'es2022',
  outfile: output,
  plugins: [{
    name: 'daylight-assets',
    setup(plugin) {
      plugin.onResolve({ filter: /^daylight:assets$/ }, () => ({ path: 'assets', namespace: 'site' }));
      plugin.onLoad({ filter: /^assets$/, namespace: 'site' }, () => ({
        contents: `export default JSON.parse(${JSON.stringify(JSON.stringify(assets))})`,
      }));
    },
  }],
});

await mkdir('dist/.openai', { recursive: true });
await copyFile('.openai/hosting.json', 'dist/.openai/hosting.json');
console.log(`Built ${output}`);
