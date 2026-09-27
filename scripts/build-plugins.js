const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const rootDir = path.resolve(__dirname, '../');
const pluginsDir = path.join(rootDir, 'plugins');
const tscJs = path.join(rootDir, 'node_modules/typescript/lib/tsc.js');

//第一步：优先编译 dasep‑common
const commonDir = path.join(pluginsDir, 'dasep-common');
console.log("\n👉 build plugin: dasep-common [priority]");
const retCommon = spawnSync(process.execPath, [tscJs, '--project', 'tsconfig.json'], {
    cwd: commonDir,
    stdio: ['inherit', 'inherit', 'inherit'],
    shell: false
});
if(retCommon.status !==0){
    console.error("❌ dasep‑common build failed, abort build");
    process.exit(1);
}

//收集插件列表，排除dasep‑common
const entries = fs.readdirSync(pluginsDir, { withFileTypes: true });
let pluginFolders = entries
    .filter(d => d.isDirectory() && d.name !== 'dasep-common')
    .map(d => path.join(pluginsDir, d.name));

//二级 connectors插件 plugins/connectors/*
const connectorsDir = path.join(pluginsDir, 'connectors');
if (fs.existsSync(connectorsDir)) {
    const connEntries = fs.readdirSync(connectorsDir, { withFileTypes: true });
    const connFolders = connEntries
        .filter(d => d.isDirectory())
        .map(d => path.join(connectorsDir, d.name));
    pluginFolders = pluginFolders.concat(connFolders);
}

let hasError = false;

for (const pluginPath of pluginFolders) {
    const pkgJsonPath = path.join(pluginPath, 'package.json');
    if (!fs.existsSync(pkgJsonPath)) {
        continue;
    }
    console.log(`\n👉 build plugin: ${path.basename(pluginPath)}`);
    const ret = spawnSync(process.execPath, [tscJs, '--project', 'tsconfig.json'], {
        cwd: pluginPath,
        stdio: ['inherit', 'inherit', 'inherit'],
        shell: false
    });

    if (ret.status !== 0) {
        console.error(`❌ build failed: ${path.basename(pluginPath)}`);
        hasError = true;
    }
}

if (hasError) {
    process.exit(1);
} else {
    console.log("\n✅ all plugins build done");
    process.exit(0);
}