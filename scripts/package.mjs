// Builds claude-notifier-<version>.vsix after the tests pass.
// Usage: node scripts/package.mjs            (build only)
//        node scripts/package.mjs --install  (build, then install into VS Code)
import { execSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const run = (cmd) => execSync(cmd, { stdio: 'inherit' });
const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const vsix = `claude-notifier-${version}.vsix`;

run('node --test "test/*.test.js"');
run(`npx --yes @vscode/vsce package --no-dependencies --allow-missing-repository --skip-license -o ${vsix}`);
if (process.argv.includes('--install')) {
  run(`code --install-extension ${vsix} --force`);
  console.log(`\nInstalled ${vsix}. Reload VS Code windows when convenient; until then the hooks already work (see README "Upgrading").`);
}
