/**
 * JsonConfigStore —— IAppConfigStore 的 JSON 配置实现。
 * 每个 section 对应 configDir/<section>.json；key 支持点分路径（如 "ui.theme"）。
 */
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
function fileOf(configDir, section) {
    return join(configDir, `${section}.json`);
}
/** 深路径取值；不存在返回 undefined。 */
function dig(obj, path) {
    let cur = obj;
    for (const seg of path) {
        if (cur === null || typeof cur !== 'object')
            return undefined;
        cur = cur[seg];
    }
    return cur;
}
/** 深路径赋值（创建中间对象）。 */
function place(obj, path, value) {
    let cur = obj;
    for (let i = 0; i < path.length - 1; i++) {
        const seg = path[i];
        const next = cur[seg];
        if (next === null || typeof next !== 'object') {
            cur[seg] = {};
        }
        cur = cur[seg];
    }
    cur[path[path.length - 1]] = value;
}
/** 深路径删除。 */
function removeAt(obj, path) {
    let cur = obj;
    for (let i = 0; i < path.length - 1; i++) {
        if (cur === null || typeof cur !== 'object')
            return;
        cur = cur[path[i]];
    }
    if (cur !== null && typeof cur === 'object') {
        delete cur[path[path.length - 1]];
    }
}
export class JsonConfigStore {
    configDir;
    constructor(configDir) {
        this.configDir = configDir;
        mkdirSync(configDir, { recursive: true });
    }
    readFileRaw(section) {
        const p = fileOf(this.configDir, section);
        if (!existsSync(p))
            return {};
        const text = readFileSync(p, 'utf8');
        if (!text.trim())
            return {};
        const parsed = JSON.parse(text); // 非法 JSON 直接抛，便于及早暴露
        return parsed && typeof parsed === 'object' ? parsed : {};
    }
    writeSection(section, obj) {
        writeFileSync(fileOf(this.configDir, section), JSON.stringify(obj, null, 2) + '\n', 'utf8');
    }
    async read(section) {
        const obj = this.readFileRaw(section);
        return Object.keys(obj).length === 0 ? undefined : obj;
    }
    async get(key, fallback) {
        const [section, ...rest] = key.split('.');
        if (!section)
            return fallback;
        const v = dig(this.readFileRaw(section), rest);
        return (v === undefined ? fallback : v);
    }
    async set(key, value) {
        const [section, ...rest] = key.split('.');
        if (!section)
            return;
        const obj = this.readFileRaw(section);
        place(obj, rest, value);
        this.writeSection(section, obj);
    }
    async write(section, value) {
        this.writeSection(section, value && typeof value === 'object' ? value : {});
    }
    async remove(key) {
        const [section, ...rest] = key.split('.');
        if (!section)
            return;
        const obj = this.readFileRaw(section);
        removeAt(obj, rest);
        this.writeSection(section, obj);
    }
}
//# sourceMappingURL=json-config-store.js.map