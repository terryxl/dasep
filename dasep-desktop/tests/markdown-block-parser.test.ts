import test from "node:test";
import assert from "node:assert/strict";
import { parseBlocks, isDelimiterRow, tableHeaderAt } from "../src/components/chat/markdown/blockParser.ts";

// ── GFM 表格识别（2026-10-18 表格可读性差的根因修复）──────────────────────────

// 模型实际输出的形态：首尾无管道 + 等宽空格对齐 + 分隔行以 --- 开头。
test('省略首尾管道的 GFM 表（模型 ASCII 对齐表）识别为 table', () => {
  const text = [
    "已为您查询到凭证管理表前5条数据：",
    "凭证编号       | 凭证类别 | 凭证日期   | 摘要           | 借方金额",
    "---------------|----------|------------|----------------|----------",
    "V2026100002    | 付       | 2026-10-06 | 预缴企业所得税 | 0",
    "V2026100001    | 记       | 2026-10-02 | 计提坏账准备   | 15000",
    "",
    "需要导出吗？",
  ].join("\n");
  const blocks = parseBlocks(text);
  assert.equal(blocks.length, 3);
  assert.equal(blocks[0].t, "paragraph");
  const tbl = blocks[1];
  assert.equal(tbl.t, "table");
  if (tbl.t === "table") {
    assert.deepEqual(tbl.header, ["凭证编号", "凭证类别", "凭证日期", "摘要", "借方金额"]);
    assert.equal(tbl.rows.length, 2);
    assert.deepEqual(tbl.rows[0], ["V2026100002", "付", "2026-10-06", "预缴企业所得税", "0"]);
  }
  assert.equal(blocks[2].t, "paragraph");
});

test('标准带首尾管道的表仍识别（不回归）', () => {
  const text = "| a | b |\n|---|---|\n| 1 | 2 |";
  const blocks = parseBlocks(text);
  assert.equal(blocks[0].t, "table");
  if (blocks[0].t === "table") {
    assert.deepEqual(blocks[0].header, ["a", "b"]);
    assert.deepEqual(blocks[0].rows, [["1", "2"]]);
  }
});

test('对齐冒号（:--- / :--: / ---:）支持', () => {
  const text = "a | b | c\n:---|:--:|---:\n1 | 2 | 3";
  const blocks = parseBlocks(text);
  assert.equal(blocks[0].t, "table");
});

test('分隔行列数与表头不一致 → 不当表格（按段落渲染）', () => {
  const text = "a | b\n---|---|---\n1 | 2";
  const blocks = parseBlocks(text);
  assert.equal(blocks[0].t, "paragraph");
});

test('无 | 的纯 --- 仍是 hr，不受表格逻辑影响', () => {
  const blocks = parseBlocks("above\n\n---\n\nbelow");
  assert.deepEqual(blocks.map((b) => b.t), ["paragraph", "hr", "paragraph"]);
});

test('表格结束后（空行）的普通段落含 | 也不误吞', () => {
  const text = "a | b\n---|---\n1 | 2\n\n结论：A|B 两种方案都行";
  const blocks = parseBlocks(text);
  assert.equal(blocks[0].t, "table");
  assert.equal(blocks[1].t, "paragraph");
});

test('表头不含 | 不触发（如文字后紧跟 ---|---）', () => {
  const text = "正文一行\n---|---";
  const blocks = parseBlocks(text);
  // 表头无 | → 不是表格；分隔行含 | 也不是 hr → 整体按段落。
  assert.equal(blocks[0].t, "paragraph");
});

// ── 单元级 ──────────────────────────────────────────────────────────────────

test("isDelimiterRow：只认 :?-+:? 单元格", () => {
  assert.deepEqual(isDelimiterRow("---|---"), ["---", "---"]);
  assert.deepEqual(isDelimiterRow("| :--- | :--: | ---: |"), [":---", ":--:", "---:"]);
  assert.equal(isDelimiterRow("a---|---"), null);
  assert.equal(isDelimiterRow("--- ---"), null); // 无 |
  assert.equal(isDelimiterRow("|||"), null); // 无 -
});

test("tableHeaderAt：列数一致才返回表头", () => {
  assert.deepEqual(tableHeaderAt("a | b", "---|---"), ["a", "b"]);
  assert.deepEqual(tableHeaderAt("| a | b |", "|---|---|"), ["a", "b"]);
  assert.equal(tableHeaderAt("a | b", "---|---|---"), null);
  assert.equal(tableHeaderAt("ab", "---|---"), null);
});
