import {readFile, writeFile, mkdir} from 'node:fs/promises';

const html = await readFile('dist/index.html','utf8');
const worker = await readFile('worker/index.mjs','utf8');
await mkdir('dist/server',{recursive:true});
await writeFile('dist/server/index.js',worker.replace("import { dashboard } from './dashboard.js';",
  'const dashboard = ' + JSON.stringify(html) + ';'));
