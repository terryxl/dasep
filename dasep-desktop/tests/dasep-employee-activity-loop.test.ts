/**
 * 回归守卫：`employee/chatSessions` 的 React effect 死循环（2026-11-15）。
 *
 * 现场：点开群聊后后端日志出现 1.6s 内 38 次 `chatSessions`，间隔 20–30ms。
 * 闭环是 `setSessions(新数组)` → `sessionOf` → `markActive` 换引用 →
 * `Employees.tsx` 上报 effect 重跑 → 未命中映射 `void load()` → 回到起点。
 * 撤掉 5s 轮询并不能解决它（它根本不是定时器）。
 *
 * 这里做**源码级不变量断言**：不渲染 React（模块前端依赖 vendor-shim 的运行时别名，
 * 在 node 测试里装配成本远高于收益），而是锁死掐断闭环的几个结构特征。
 * 任何一处被改回去，测试立刻失败 —— 这正是本次 bug 会在无声无息中复发的方式。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = fileURLToPath(new URL(".", import.meta.url));
const source = readFileSync(
  resolve(here, "../../dasep-modules/dasep-employee/frontend/workspaces/employees/useEmployeeActivity.ts"),
  "utf8",
);
const employees = readFileSync(
  resolve(here, "../../dasep-modules/dasep-employee/frontend/workspaces/employees/Employees.tsx"),
  "utf8",
);

/** 取某个 useCallback 末尾的依赖数组文本（允许跨行）。 */
function callbackDeps(name: string): string {
  const start = source.indexOf(`const ${name} = useCallback`);
  assert.notEqual(start, -1, `找不到 ${name} 的 useCallback`);
  const m = /\},\s*\[([^\]]*)\]\s*,?\s*\)/.exec(source.slice(start, start + 6000));
  assert.ok(m, `解析不出 ${name} 的依赖数组`);
  return m[1]!.replace(/\s+/g, "");
}

test("markActive 只依赖稳定的 load，不随 sessions / sessionOf 换引用", () => {
  // Employees.tsx 的上报 effect 把它放进依赖数组；一旦它变，effect 就会在每次
  // load 之后重跑 —— 这是循环的第 4 环。
  assert.equal(callbackDeps("markActive"), "load");
});

test("Employees.tsx 的上报 effect 只由用户动作驱动", () => {
  const m = /useEffect\(\(\) => \{[\s\S]*?markRowActive[\s\S]*?\}, \[([^\]]*)\]\)/.exec(employees);
  assert.ok(m, "找不到上报 effect");
  const deps = m[1]!.replace(/\s+/g, "");
  assert.ok(deps.includes("chatFor"));
  assert.ok(deps.includes("selectedTeamId"));
  assert.ok(deps.includes("markRowActive"));
  // 不能把 sessions / activity 之类的高频状态挂进依赖，否则每次列表回来都重跑。
  assert.ok(!/sessions|activity\./.test(deps));
});

test("load 单飞 + 内容比对保留旧 state 引用", () => {
  assert.match(source, /if \(inflight\.current !== null\) return inflight\.current/);
  assert.match(source, /setSessions\(\(prev\) => \(sameRows\(prev, rows\) \? prev : rows\)\)/);
});

test("未命中的补拉有配额，后端始终缺行也不会无限请求", () => {
  assert.match(source, /MISS_RELOAD_MAX/);
  assert.match(source, /MISS_RELOAD_GAP_MS/);
  // 配额判定必须发生在 void load() 之前，且带次数 / 间隔两个条件。
  const guard = source.indexOf("const allowed =");
  const call = source.indexOf("void load()", guard);
  assert.ok(guard !== -1 && call > guard, "补拉前缺少配额判定");
  assert.match(source.slice(guard, call), /rec!\.count < MISS_RELOAD_MAX/);
  assert.match(source.slice(guard, call), /MISS_RELOAD_GAP_MS/);
});

test("稳态没有周期性定时器（只看代码，注释里的说明不算）", () => {
  const code = source
    .split("\n")
    .filter((line) => !/^\s*(\/\/|\*|\/\*)/.test(line))
    .join("\n");
  assert.doesNotMatch(code, /setInterval\(/);
});
