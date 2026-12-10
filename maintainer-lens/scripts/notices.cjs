const fs = require('node:fs');
const path = require('node:path');
const { dependencies } = require('../package.json');

const root = path.resolve(__dirname, '..');
const notices = ['Maintainer Lens third-party notices', ''];
const pending = Object.keys(dependencies);
const seen = new Set();
for (const name of pending) {
  if (seen.has(name)) continue;
  seen.add(name);
  const directory = path.join(root, 'node_modules', name);
  const metadata = JSON.parse(fs.readFileSync(path.join(directory, 'package.json'), 'utf8'));
  const names = fs.readdirSync(directory).filter(filename => /^(license|licence|notice|copying)(\.|$)/i.test(filename));
  if (!names.length) throw new Error(`No bundled license text found for ${name}`);
  notices.push(`${name} ${metadata.version}`, ...names.map(filename => fs.readFileSync(path.join(directory, filename), 'utf8').trim()), '');
  pending.push(...Object.keys(metadata.dependencies ?? {}));
}
fs.writeFileSync(path.join(root, 'dist', 'THIRD_PARTY_NOTICES.txt'), `${notices.join('\n')}\n`);
