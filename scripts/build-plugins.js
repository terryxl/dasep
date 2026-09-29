const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const rootDir = path.resolve(__dirname, '../');
const pluginsDir = path.join(rootDir, 'dasep-plugins');
const tscJs = path.join(rootDir, 'node_modules/typescript/lib/tsc.js');

// 注：dasep-common / dasep-storage 是顶层包，由根 package.json 的 build:common / build:storage 编译。

// 插件按能力职责分目录：dasep-plugins/<layer-slug>/<plugin-id>/
// 目录名必须是纯英文 kebab-case，不含 L<n>- 前缀、不含中文。
// 例：dasep-plugins/foundation/dasep-manager、dasep-plugins/persistence/dasep-store-sql
const LAYER_SLUGS = new Set([
    'foundation',
    'control-security',
    'asset-authorization',
    'ai-capability',
    'execution-collaboration',
    'connectors',
    'observability',
    'persistence',
]);

function collectPlugins(dir) {
    if (!fs.existsSync(dir)) return [];
    const folders = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const layerPath = path.join(dir, entry.name);
        if (LAYER_SLUGS.has(entry.name)) {
            // 职责目录：其下每个含 package.json 的子目录都是一个插件
            for (const sub of fs.readdirSync(layerPath, { withFileTypes: true })) {
                if (!sub.isDirectory()) continue;
                if (fs.existsSync(path.join(layerPath, sub.name, 'package.json'))) {
                    folders.push(path.join(layerPath, sub.name));
                }
            }
        } else if (fs.existsSync(path.join(layerPath, 'package.json'))) {
            folders.push(layerPath);
        }
    }
    return folders;
}

const pluginFolders = collectPlugins(pluginsDir).sort();
let hasError = false;

for (const pluginPath of pluginFolders) {
    console.log(`build plugin: ${path.relative(pluginsDir, pluginPath)}`);
    const ret = spawnSync(process.execPath, [tscJs, '--project', 'tsconfig.json'], {
        cwd: pluginPath,
        stdio: ['inherit', 'inherit', 'inherit'],
        shell: false
    });

    if (ret.status !== 0) {
        console.error(`❌ build failed: ${path.relative(pluginsDir, pluginPath)}`);
        hasError = true;
    }
}

if (hasError) {
    process.exit(1);
} else {
    console.log(`\n✅ all plugins build done (${pluginFolders.length} plugins)`);
    process.exit(0);
}
