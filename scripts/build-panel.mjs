import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const sdkBundlePath = fileURLToPath(import.meta.resolve('@modelcontextprotocol/ext-apps/app-with-deps'));
const panelScriptPath = resolve(root, 'ui/panel.js');
const outputPath = resolve(root, 'dist/panel.html');

const sdkBundle = readFileSync(sdkBundlePath, 'utf8');
const exportMatch = sdkBundle.match(/export\s*\{([^}]+)\}\s*;?\s*$/);
if (!exportMatch) {
  throw new Error(`无法解析 ${sdkBundlePath} 的导出声明。`);
}

const sdkBody = sdkBundle.slice(0, exportMatch.index);
const exportEntries = exportMatch[1]
  .split(',')
  .map((entry) => entry.trim())
  .filter(Boolean)
  .map((entry) => {
    const aliased = entry.match(/^(\S+)\s+as\s+(\S+)$/);
    return aliased ? `${aliased[2]}: ${aliased[1]}` : entry;
  });

const panelScript = readFileSync(panelScriptPath, 'utf8');
const combinedJs = [
  'const { App, applyDocumentTheme, applyHostStyleVariables, McpUiOpenLinkResultSchema } = (() => {',
  sdkBody,
  `return { ${exportEntries.join(', ')} };`,
  '})();',
  panelScript,
]
  .join('\n')
  .replace(/<\/script/gi, '<\\/script');

const template = readFileSync(resolve(root, 'ui/panel.html'), 'utf8');
const html = template.replace('/* compiled panel */', () => combinedJs);
mkdirSync(dirname(outputPath), { recursive: true });
writeFileSync(outputPath, html, 'utf8');
