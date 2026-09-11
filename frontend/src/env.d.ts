/// <reference types="vite/client" />
declare module '*.vue' {
  import type { DefineComponent } from 'vue'
  const component: DefineComponent<{}, {}, any>
  export default component
}

// Monaco 的副作用入口与贡献模块没有独立类型声明
declare module 'monaco-editor/esm/vs/editor/edcore.main'
declare module 'monaco-editor/esm/vs/editor/browser/coreCommands'
declare module 'monaco-editor/esm/vs/editor/contrib/*/browser/*'
declare module 'monaco-editor/esm/vs/basic-languages/sql/sql.contribution'
