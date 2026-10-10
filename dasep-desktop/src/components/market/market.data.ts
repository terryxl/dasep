/**
 * 应用市场（market）数据与类型 —— 纯数据，无 React、无浏览器 API。
 *
 * 当前为框架期的本地样例数据（对齐 design/market.html）；后续可替换为 DSH / 云端真实市场接口。
 * 三类内容：提示词（prompt）/ 技能（skill）/ 连接器（conn），各有独立卡片组件。
 */

/** 内容类型。 */
export type MarketKind = "prompt" | "skill" | "conn";

/** 来源：官方 / 团队市场 / 社区市场。 */
export type MarketSource = "官方" | "团队" | "社区";

/** 安装状态：未安装 / 已安装（连接器为已连接）/ 待更新。 */
export type MarketState = "not" | "installed" | "update";

/** 「＋ 新加」弹出层的四种动作。 */
export type CreateKind = "prompt" | "skill" | "upload" | "conn";

/** 一级 tab（内容类型）。 */
export type MarketTab = MarketKind;

/** 二级 tab（来源筛选 + 已安装 + 待审核）。 */
export type MarketSourceFilter = "all" | MarketSource | "installed" | "pending";

/** 一条市场内容。 */
export interface MarketItem {
  id: string;
  kind: MarketKind;
  source: MarketSource;
  /** 初始状态；运行期安装状态由页面状态覆盖。 */
  state: MarketState;
  name: string;
  /** 「官方 · v1.3.0」这类元信息。 */
  meta: string;
  desc: string;
  /** 评分（不含星号）。 */
  rate: string;
  /** 安装 / 接入次数（已格式化）。 */
  installs: string;
  /** marketIcons 图标键。 */
  icon: string;
  /** 社区提交、尚未审核上架的条目（供「待审核」筛选）。 */
  pending?: boolean;
}

/** 三个卡片组件共用的 props。 */
export interface MarketCardProps {
  item: MarketItem;
  state: MarketState;
  /** 安装 / 更新 / 接入：把该条目置为「已安装」。 */
  onInstall: (id: string) => void;
  /** 打开该条目的详情弹窗。 */
  onDetail: (item: MarketItem) => void;
}

/** 「＋ 新加」创建 / 上传表单提交后的产出：把新条目加入市场列表。 */
export interface CreatedPrompt {
  name: string;
  desc: string;
  body: string;
  scope: string;
}
export interface CreatedSkill {
  name: string;
  desc: string;
  slash: string;
  steps: string;
  useConn: boolean;
  useFile: boolean;
}
export interface CreatedConn {
  name: string;
  type: string;
  endpoint: string;
  auth: string;
  credential: string;
}
export interface CreatedUpload {
  name: string;
  file: string;
}

/** 一级 tab：字前带颜色小点，颜色沿用市场语义色（提示词=品牌蓝，技能=紫，连接器=青）。 */
export const MARKET_TABS: { id: MarketTab; label: string; color: string }[] = [
  { id: "prompt", label: "提示词", color: "#6d7bff" },
  { id: "skill", label: "技能", color: "#a78bfa" },
  { id: "conn", label: "连接器", color: "#22d3ee" },
];

/** 二级 tab（来源筛选）；「已安装」按安装状态筛，「待审核」为社区提交暂未上架的内容。 */
export const MARKET_SOURCES: { id: MarketSourceFilter; label: string }[] = [
  { id: "all", label: "全部来源" },
  { id: "官方", label: "官方" },
  { id: "团队", label: "团队市场" },
  { id: "社区", label: "社区市场" },
  { id: "installed", label: "已安装" },
  { id: "pending", label: "待审核" },
];

/** 市场内容样例数据（对齐 design/market.html）。 */
export const MARKET_ITEMS: MarketItem[] = [
  { id: "p-01", kind: "prompt", source: "官方", state: "installed", name: "销售话术生成", meta: "官方 · v1.3.0", desc: "按客户画像生成跟进话术，支持行业模板与语气切换。", rate: "4.8", installs: "1,240", icon: "sparkle" },
  { id: "p-02", kind: "prompt", source: "官方", state: "installed", name: "供应商催款函", meta: "官方 · v1.1.2", desc: "按账期与往来记录一键起草催款函，附对账摘要。", rate: "4.6", installs: "986", icon: "tag" },
  { id: "p-03", kind: "prompt", source: "团队", state: "not", name: "周报自动汇总", meta: "团队 · v2.0.1", desc: "聚合本周任务、审批与邮件生成结构化周报。", rate: "4.4", installs: "2,310", icon: "doclines" },
  { id: "p-04", kind: "prompt", source: "团队", state: "not", name: "竞品分析报告", meta: "团队 · v1.0.4", desc: "扫描价格、功能与舆情输出竞品对比报告。", rate: "4.2", installs: "654", icon: "doc" },
  { id: "p-05", kind: "prompt", source: "官方", state: "installed", name: "会议纪要整理", meta: "官方 · v1.5.0", desc: "转写后自动提炼待办、结论与责任人。", rate: "4.7", installs: "3,052", icon: "board" },
  { id: "p-06", kind: "prompt", source: "社区", state: "not", name: "Excel 数据核查", meta: "社区 · v0.9.1", desc: "按规则批量核查表格口径与越界值。", rate: "4.0", installs: "388", icon: "grid" },
  { id: "p-07", kind: "prompt", source: "团队", state: "update", name: "客户回访跟进", meta: "团队 · v1.2.3", desc: "结合 CRM 记录生成回访提纲并预约提醒。", rate: "4.5", installs: "1,102", icon: "sparkleplus" },
  { id: "p-08", kind: "prompt", source: "社区", state: "not", name: "产品需求文档", meta: "社区 · v0.8.2", desc: "从对话纪要自动整理 PRD 结构与验收标准。", rate: "3.9", installs: "233", icon: "docdown" },

  { id: "s-01", kind: "skill", source: "官方", state: "installed", name: "Excel 报表专家", meta: "官方 · v2.3.0", desc: "透视汇总、公式校验与可视化报表编排。", rate: "4.9", installs: "5,421", icon: "doclines" },
  { id: "s-02", kind: "skill", source: "官方", state: "installed", name: "数据清洗引擎", meta: "官方 · v1.7.2", desc: "去重、补全与口径统一，支持 40+ 清洗规则。", rate: "4.7", installs: "3,880", icon: "list" },
  { id: "s-03", kind: "skill", source: "团队", state: "not", name: "邮件商务撰写", meta: "团队 · v1.2.0", desc: "语气适配中英文商务邮件，自动排版签名。", rate: "4.3", installs: "1,742", icon: "mail" },
  { id: "s-04", kind: "skill", source: "团队", state: "not", name: "合同条款审查", meta: "团队 · v0.9.4", desc: "风险条款标注、变更差异与修改建议。", rate: "4.1", installs: "927", icon: "swap" },
  { id: "s-05", kind: "skill", source: "社区", state: "update", name: "市场趋势分析", meta: "社区 · v1.0.2", desc: "销量、价格与舆情联动输出趋势研判。", rate: "4.4", installs: "1,513", icon: "chart" },
  { id: "s-06", kind: "skill", source: "官方", state: "installed", name: "代码审查助手", meta: "官方 · v1.4.1", desc: "按规范检查提交差异，回归风险提示。", rate: "4.6", installs: "2,240", icon: "code" },

  { id: "c-01", kind: "conn", source: "官方", state: "installed", name: "金蝶云星空", meta: "官方 · v3.1.0", desc: "账套、单据与库存双写，含权限隔离。", rate: "4.9", installs: "3,120", icon: "bag" },
  { id: "c-02", kind: "conn", source: "团队", state: "installed", name: "本地 WMS", meta: "团队 · v2.2.1", desc: "出入库实时回传与库位状态同步。", rate: "4.5", installs: "1,846", icon: "globe" },
  { id: "c-03", kind: "conn", source: "团队", state: "not", name: "CRM 销售云", meta: "团队 · v1.6.0", desc: "商机、跟进与漏斗数据双向同步。", rate: "4.2", installs: "990", icon: "clock" },
  { id: "c-04", kind: "conn", source: "官方", state: "installed", name: "企业微信", meta: "官方 · v1.9.2", desc: "审批推送、告警提醒与机器人命令。", rate: "4.8", installs: "8,410", icon: "chat" },
  { id: "c-05", kind: "conn", source: "社区", state: "not", name: "飞书开放平台", meta: "社区 · v1.0.1", desc: "多维表格与审批流对接，免代码搭建。", rate: "4.1", installs: "704", icon: "layers" },
  { id: "c-06", kind: "conn", source: "官方", state: "installed", name: "邮件 SMTP", meta: "官方 · v1.2.4", desc: "定时摘要、审计副本与失败重发。", rate: "4.3", installs: "2,687", icon: "mail" },
];
