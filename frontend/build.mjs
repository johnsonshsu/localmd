// Builds the browser bundles into ../static/vendor (run: npm install && npm run build)
import { build } from 'esbuild';
import { cpSync, mkdirSync, copyFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const out = join(here, '..', 'static', 'vendor');
mkdirSync(out, { recursive: true });

const common = { bundle: true, minify: true, format: 'iife', target: 'es2020', logLevel: 'info' };

await build({ ...common, entryPoints: [join(here, 'lib-entry.js')], outfile: join(out, 'mdlib.js') });
await build({ ...common, entryPoints: [join(here, 'editor-entry.js')], outfile: join(out, 'editor.js') });

// KaTeX stylesheet + fonts
const katexDist = join(here, 'node_modules', 'katex', 'dist');
copyFileSync(join(katexDist, 'katex.min.css'), join(out, 'katex.min.css'));
cpSync(join(katexDist, 'fonts'), join(out, 'fonts'), { recursive: true });

// Lazy-loaded diagram engines
copyFileSync(join(here, 'node_modules', 'mermaid', 'dist', 'mermaid.min.js'), join(out, 'mermaid.min.js'));
copyFileSync(join(here, 'node_modules', '@viz-js', 'viz', 'dist', 'viz-global.js'), join(out, 'viz-global.js'));

console.log('vendor bundles written to', out);
