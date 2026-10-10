/**
 * 全域数映（reflect）数据与类型 —— 纯数据，无 React。
 *
 * 三级结构：业务系统 → 业务模块 → 业务。
 * 部分系统没有「模块」这一层，二级直接就是业务（businesses 直接挂在 system 下）。
 */

/** 业务（最小单元）。 */
export interface RfBusiness {
  id: string;
  name: string;
}

/** 业务模块（系统的下一级）。 */
export interface RfModule {
  id: string;
  name: string;
  businesses: RfBusiness[];
}

/** 业务系统（第一级）。 */
export interface RfSystem {
  id: string;
  name: string;
  /** 对应 components/icons.tsx 的 ICONS 键。 */
  icon: string;
  /** 有模块时列出模块；无模块时二级直接是业务（见 businesses）。 */
  modules?: RfModule[];
  /** 无模块系统：二级即为业务。 */
  businesses?: RfBusiness[];
}

/** 当前选中的层级位置。 */
export interface RfActive {
  systemId?: string;
  moduleId?: string;
  businessId?: string;
}

export const REFLECT_SYSTEMS: RfSystem[] = [
  {
    id: "yonyou",
    name: "用友 ERP",
    icon: "db",
    modules: [
      {
        id: "yonyou-gl",
        name: "总账",
        businesses: [
          { id: "yonyou-gl-1", name: "凭证管理" },
          { id: "yonyou-gl-2", name: "科目余额表" },
          { id: "yonyou-gl-3", name: "期末结账" },
        ],
      },
      {
        id: "yonyou-rpt",
        name: "报表",
        businesses: [
          { id: "yonyou-rpt-1", name: "财务报表" },
          { id: "yonyou-rpt-2", name: "自定义报表" },
        ],
      },
      {
        id: "yonyou-fa",
        name: "固定资产",
        businesses: [
          { id: "yonyou-fa-1", name: "资产卡片" },
          { id: "yonyou-fa-2", name: "折旧计提" },
        ],
      },
    ],
  },
  {
    id: "oa",
    name: "泛微 OA",
    icon: "filetext",
    modules: [
      {
        id: "oa-flow",
        name: "流程审批",
        businesses: [
          { id: "oa-flow-1", name: "请假申请" },
          { id: "oa-flow-2", name: "报销申请" },
          { id: "oa-flow-3", name: "用印申请" },
        ],
      },
      {
        id: "oa-doc",
        name: "公文管理",
        businesses: [
          { id: "oa-doc-1", name: "发文登记" },
          { id: "oa-doc-2", name: "收文登记" },
        ],
      },
    ],
  },
  {
    id: "feishu",
    name: "飞书",
    icon: "chat",
    businesses: [
      { id: "feishu-1", name: "即时消息" },
      { id: "feishu-2", name: "云文档" },
      { id: "feishu-3", name: "视频会议" },
      { id: "feishu-4", name: "多维表格" },
    ],
  },
  {
    id: "dingtalk",
    name: "钉钉",
    icon: "bell",
    businesses: [
      { id: "dingtalk-1", name: "考勤打卡" },
      { id: "dingtalk-2", name: "审批中心" },
      { id: "dingtalk-3", name: "智能人事" },
    ],
  },
  {
    id: "kingdee",
    name: "金蝶 ERP",
    icon: "chart",
    modules: [
      {
        id: "kingdee-fin",
        name: "财务",
        businesses: [
          { id: "kingdee-fin-1", name: "总账" },
          { id: "kingdee-fin-2", name: "应收应付" },
        ],
      },
      {
        id: "kingdee-sc",
        name: "供应链",
        businesses: [
          { id: "kingdee-sc-1", name: "采购管理" },
          { id: "kingdee-sc-2", name: "销售管理" },
          { id: "kingdee-sc-3", name: "库存管理" },
        ],
      },
    ],
  },
  {
    id: "wecom",
    name: "企业微信",
    icon: "merge",
    businesses: [
      { id: "wecom-1", name: "客户联系" },
      { id: "wecom-2", name: "日程会议" },
      { id: "wecom-3", name: "应用管理" },
    ],
  },
];

/** 命中的业务行（含其所属系统 / 模块名），供右侧表格使用。 */
export interface RfBusinessRow {
  id: string;
  business: string;
  system: string;
  module: string;
}

/** 把系统树按选区（可选搜索词）拍平成业务行。 */
export function reflectRows(active: RfActive, search: string): RfBusinessRow[] {
  const kw = search.trim().toLowerCase();
  const rows: RfBusinessRow[] = [];

  for (const sys of REFLECT_SYSTEMS) {
    if (active.systemId && sys.id !== active.systemId) continue;
    if (sys.modules) {
      for (const mod of sys.modules) {
        if (active.moduleId && mod.id !== active.moduleId) continue;
        for (const b of mod.businesses) {
          if (active.businessId && b.id !== active.businessId) continue;
          const text = `${sys.name} ${mod.name} ${b.name}`.toLowerCase();
          if (kw && !text.includes(kw)) continue;
          rows.push({ id: b.id, business: b.name, system: sys.name, module: mod.name });
        }
      }
    } else {
      for (const b of sys.businesses ?? []) {
        if (active.businessId && b.id !== active.businessId) continue;
        const text = `${sys.name} ${b.name}`.toLowerCase();
        if (kw && !text.includes(kw)) continue;
        rows.push({ id: b.id, business: b.name, system: sys.name, module: "—" });
      }
    }
  }
  return rows;
}

/** 当前选区标题（右侧顶部长条）。 */
export function reflectTitle(active: RfActive): string {
  if (active.businessId) {
    for (const sys of REFLECT_SYSTEMS) {
      if (sys.modules) {
        for (const m of sys.modules) {
          const b = m.businesses.find((x) => x.id === active.businessId);
          if (b) return b.name;
        }
      } else {
        const b = sys.businesses?.find((x) => x.id === active.businessId);
        if (b) return b.name;
      }
    }
  }
  if (active.moduleId) {
    for (const sys of REFLECT_SYSTEMS) {
      const m = sys.modules?.find((x) => x.id === active.moduleId);
      if (m) return m.name;
    }
  }
  if (active.systemId) {
    return REFLECT_SYSTEMS.find((x) => x.id === active.systemId)?.name ?? "全域数映";
  }
  return "全域数映";
}

/** 系统 / 模块 / 业务总数（头部卡片副标题）。 */
export const REFLECT_COUNTS = (() => {
  let modules = 0;
  let businesses = 0;
  for (const sys of REFLECT_SYSTEMS) {
    modules += sys.modules?.length ?? 0;
    businesses += sys.modules
      ? sys.modules.reduce((n, m) => n + m.businesses.length, 0)
      : sys.businesses?.length ?? 0;
  }
  return { systems: REFLECT_SYSTEMS.length, modules, businesses };
})();
