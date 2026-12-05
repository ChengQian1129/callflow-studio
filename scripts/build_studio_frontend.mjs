import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { build } from 'vite';

const [destination] = process.argv.slice(2);
if (!destination) throw new Error('Usage: node scripts/build_studio_frontend.mjs <new-output-directory>');
const outDir = path.resolve(destination);
await mkdir(outDir);

const packageRoots = new Set();
function collectDependencies(name) {
  return {
    name,
    generateBundle(_options, bundle) {
      for (const chunk of Object.values(bundle)) {
        if (chunk.type !== 'chunk' || chunk.fileName.startsWith('protected/')) continue;
        for (const id of Object.keys(chunk.modules)) {
          const modulePath = id.replace(/^\0+/, '').replaceAll('\\', '/');
          const marker = '/node_modules/';
          const start = modulePath.lastIndexOf(marker);
          if (start === -1) continue;
          const packageStart = start + marker.length;
          const components = modulePath.slice(packageStart).split('/');
          const nameParts = components[0].startsWith('@') ? 2 : 1;
          packageRoots.add(modulePath.slice(0, packageStart) + components.slice(0, nameParts).join('/'));
        }
      }
    },
  };
}

await build({
  plugins: [collectDependencies('studio-frontend-dependencies')],
  worker: { plugins: () => [collectDependencies('studio-worker-dependencies')] },
  build: { outDir, emptyOutDir: false },
});

const notices = new Map();
for (const root of packageRoots) {
  const metadata = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));
  const files = (await readdir(root, { withFileTypes: true }))
    .filter(entry => entry.isFile() && /^(license|licence|notice|copying|copyright)/i.test(entry.name))
    .map(entry => entry.name).sort();
  if (!metadata.license || !files.length) {
    throw new Error(`License notice missing for ${metadata.name} ${metadata.version}`);
  }
  const label = `${metadata.name} ${metadata.version}`;
  const content = [`${label} | ${metadata.license}`];
  for (const file of files) {
    content.push(file, (await readFile(path.join(root, file), 'utf8')).replace(/^\uFEFF/, '').trimEnd());
  }
  const entry = content.join('\n');
  if (notices.has(label) && notices.get(label) !== entry) {
    throw new Error(`Conflicting license notices for ${label}`);
  }
  notices.set(label, entry);
}
if (!notices.size) throw new Error('No frontend dependency licenses were collected');
const heading = [
  'Third-party notices for the Callflow Studio frontend',
  'These notices are from dependency versions included in the Windows frontend build.',
  'The Callflow Studio project license is provided separately.',
].join('\n');
const ordered = [...notices.keys()].sort((first, second) => first.localeCompare(second, 'en'));
await writeFile(path.join(outDir, 'FRONTEND-THIRD-PARTY-NOTICES.txt'),
  [heading, ...ordered.map(label => notices.get(label))].join('\n\n') + '\n', { flag: 'wx' });
console.log(`Collected notices for ${notices.size} frontend dependencies.`);
