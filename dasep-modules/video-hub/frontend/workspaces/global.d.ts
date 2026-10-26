/**
 * 前端环境声明：CSS Modules 导入的类型兜底。
 * scss 由 vite/sass 编译，TS 侧统一视为「类名 → 字符串」映射。
 */
declare module '*.module.scss' {
  const classes: Record<string, string>
  export default classes
}

declare module '*.scss' {
  const classes: Record<string, string>
  export default classes
}
