// 仅用于 tsconfig.check.json 的本地类型校验：把 scss / css 模块当作类名对象，
// 避免 tsc 因找不到样式声明而报 TS2307（运行时由消费方 Vite 的 css modules 编译）。
declare module '*.module.scss' {
  const classes: Readonly<Record<string, string>>
  export default classes
}
declare module '*.scss' {
  const classes: Readonly<Record<string, string>>
  export default classes
}
declare module '*.css' {
  const classes: Readonly<Record<string, string>>
  export default classes
}
