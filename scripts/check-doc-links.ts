import { readFileSync, existsSync, statSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
// Curated navigation surface, not a claim to validate every historical proposal.
const files = ['README.md', 'CONTRIBUTING.md', 'SECURITY.md', 'CHANGELOG.md', 'docs/README.md', 'docs/status.md', 'docs/branding-compatibility.md'];
let failures = 0;
for (const file of files) {
  const text = readFileSync(file, 'utf8');
  for (const match of text.matchAll(/!?\[[^\]]*\]\(([^\s)]+)\)/g)) {
    const href = match[1];
    if (/^[a-z][a-z0-9+.-]*:/i.test(href)) continue;
    const [path, fragment] = href.split('#');
    const target = resolve(dirname(file), decodeURIComponent(path || file.split('/').at(-1)!));
    let valid = existsSync(target);
    if (valid && fragment && statSync(target).isFile() && target.endsWith('.md')) {
      const content = readFileSync(target, 'utf8');
      const anchors = [...content.matchAll(/^#{1,6}\s+(.+)$/gm)].map(m => m[1].toLowerCase().replace(/[^\p{L}\p{N}_\-\s]/gu, '').replace(/\s/g, '-'));
      valid = anchors.includes(decodeURIComponent(fragment));
    }
    if (!valid) { console.error(`${file}: unresolved local link ${href}`); failures++; }
  }
}
if (failures) process.exit(1);
console.log(`Local documentation links passed (${files.length} navigation documents; external URLs excluded)`);
