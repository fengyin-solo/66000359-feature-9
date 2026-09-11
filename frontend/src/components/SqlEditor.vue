<template>
  <div>
    <div class="relative">
      <div ref="containerRef" class="w-full rounded overflow-hidden border border-slate-600 focus-within:border-cyan-500" style="height:288px"></div>
      <div v-if="loading" class="absolute inset-0 flex items-center justify-center bg-slate-900/80 text-xs text-slate-500 rounded">
        正在加载 SQL 编辑器…
      </div>
    </div>
    <!-- 实时提醒：输入时（分析前）即可看到 -->
    <div class="mt-2 space-y-1">
      <div v-if="!risks.length && !loading" class="text-xs flex items-center gap-2 bg-green-900/20 border border-green-800 rounded px-2 py-1.5">
        <span class="text-green-400">✓</span><span class="text-green-300">未检测到风险语句</span>
      </div>
      <button
        v-for="(r, i) in risks"
        :key="i"
        type="button"
        @click="reveal(r)"
        :class="[
          'w-full text-left text-xs flex items-start gap-2 rounded px-2 py-1.5 border transition-colors',
          r.severity === 'error' ? 'bg-red-900/30 border-red-700 hover:bg-red-900/50'
            : r.severity === 'warning' ? 'bg-orange-900/30 border-orange-700 hover:bg-orange-900/50'
            : 'bg-slate-700/40 border-slate-600 hover:bg-slate-700/70'
        ]"
      >
        <span :class="r.severity === 'error' ? 'text-red-400' : r.severity === 'warning' ? 'text-orange-400' : 'text-slate-400'">
          {{ r.severity === 'error' ? '⛔' : r.severity === 'warning' ? '⚠' : 'ℹ' }}
        </span>
        <span class="flex-1">
          <span :class="r.severity === 'error' ? 'text-red-300' : r.severity === 'warning' ? 'text-orange-300' : 'text-slate-300'">{{ r.message }}</span>
          <span class="text-slate-500">（第 {{ r.startLine + 1 }} 行）</span>
        </span>
      </button>
    </div>
  </div>
</template>

<script setup lang="ts">
import { ref, shallowRef, watch, onMounted, onBeforeUnmount } from 'vue'
import type * as Monaco from 'monaco-editor'
import { detectRisks, findTableRefs, type RiskHit } from '../lib/sqlHighlights'

const props = withDefaults(defineProps<{
  modelValue: string
  knownTables?: string[]
}>(), {
  knownTables: () => []
})
const emit = defineEmits<{
  (e: 'update:modelValue', value: string): void
}>()

const TABLE_TOKEN = 'sqlKnownTable'
const UNKNOWN_TABLE_TOKEN = 'sqlUnknownTable'
const MODEL_URI_PATH = 'inmemory://sql-visualizer/query.sql'

const containerRef = ref<HTMLDivElement | null>(null)
const risks = ref<RiskHit[]>([])
const loading = ref(true)

// Monaco 通过动态 import 加载，编辑器相关代码单独分块
let monaco: typeof Monaco
let model: Monaco.editor.ITextModel
const editor = shallowRef<Monaco.editor.IStandaloneCodeEditor | null>(null)
let decorations: Monaco.editor.IEditorDecorationsCollection | null = null
let knownTableNames: string[] = []
let updateTimer: ReturnType<typeof setTimeout> | undefined

async function loadMonaco(): Promise<typeof Monaco> {
  const [m, editorWorkerModule] = await Promise.all([
    import('monaco-editor/esm/vs/editor/editor.api'),
    import('monaco-editor/esm/vs/editor/editor.worker?worker'),
    // 仅注册实际需要的编辑器能力（editor.api 自带基础编辑器，不含全部语言包）
    import('monaco-editor/esm/vs/editor/browser/coreCommands'),
    import('monaco-editor/esm/vs/editor/contrib/clipboard/browser/clipboard'),
    import('monaco-editor/esm/vs/editor/contrib/contextmenu/browser/contextmenu'),
    import('monaco-editor/esm/vs/editor/contrib/find/browser/findController'),
    import('monaco-editor/esm/vs/editor/contrib/folding/browser/folding'),
    import('monaco-editor/esm/vs/editor/contrib/bracketMatching/browser/bracketMatching'),
    import('monaco-editor/esm/vs/editor/contrib/multicursor/browser/multicursor'),
    import('monaco-editor/esm/vs/editor/contrib/linesOperations/browser/linesOperations'),
    import('monaco-editor/esm/vs/editor/contrib/wordOperations/browser/wordOperations'),
    import('monaco-editor/esm/vs/editor/contrib/comment/browser/comment'),
    import('monaco-editor/esm/vs/editor/contrib/hover/browser/hover'),
    import('monaco-editor/esm/vs/editor/contrib/gotoError/browser/gotoError'),
    import('monaco-editor/esm/vs/editor/contrib/codeAction/browser/codeActionContributions'),
    import('monaco-editor/esm/vs/editor/contrib/suggest/browser/suggestController'),
    import('monaco-editor/esm/vs/editor/contrib/semanticTokens/browser/documentSemanticTokens'),
    import('monaco-editor/esm/vs/basic-languages/sql/sql.contribution'),
  ])
  ;(self as any).MonacoEnvironment = {
    getWorker() { return new editorWorkerModule.default() }
  }
  return m
}

function configureMonaco() {
  // 关键字/字符串/注释等沿用内置 SQL tokenizer，这里只定制配色
  monaco.editor.defineTheme('sql-visualizer-dark', {
    base: 'vs-dark',
    inherit: true,
    rules: [
      { token: '', foreground: '94a3b8' },
      { token: 'keyword.sql', foreground: '38bdf8', fontStyle: 'bold' },
      { token: 'operator.sql', foreground: 'e2e8f0' },
      { token: 'number.sql', foreground: 'f472b6' },
      { token: 'string.sql', foreground: '86efac' },
      { token: 'comment.sql', foreground: '64748b', fontStyle: 'italic' },
      { token: 'predefined.sql', foreground: 'c084fc' },
      // 语义高亮：表名
      { token: TABLE_TOKEN, foreground: '22d3ee' },
      { token: UNKNOWN_TABLE_TOKEN, foreground: 'f87171', fontStyle: 'underline' },
    ],
    colors: {
      'editor.background': '#0f172a',
      'editorLineNumber.foreground': '#475569',
      'editor.lineHighlightBackground': '#1e293b55',
      'editorCursor.foreground': '#22d3ee',
      'editorIndentGuide.background': '#1e293b',
      'editorWhitespace.foreground': '#334155',
      'editorGutter.background': '#0f172a',
    },
  })

  // 表名语义高亮：schema 中存在的表显示青色，未知表显示红色下划线（配合 marker）
  monaco.languages.registerDocumentSemanticTokensProvider('sql', {
    getLegend() {
      return { tokenTypes: [TABLE_TOKEN, UNKNOWN_TABLE_TOKEN], tokenModifiers: [] }
    },
    releaseDocumentSemanticTokens() { /* no cache */ },
    provideDocumentSemanticTokens(doc) {
      const known = new Set(knownTableNames.map(t => t.toLowerCase()))
      const refs = findTableRefs(doc.getValue(), known)
      const data: number[] = []
      let prevLine = 0
      let prevChar = 0
      for (const ref of refs) {
        const startPos = doc.getPositionAt(ref.start)
        const endPos = doc.getPositionAt(ref.end)
        const line = startPos.lineNumber - 1
        const char = startPos.column - 1
        const len = endPos.column - startPos.column
        data.push(
          line - prevLine,
          line === prevLine ? char - prevChar : char,
          len,
          ref.known ? 0 : 1,
          0,
        )
        prevLine = line
        prevChar = char
      }
      return { data: new Uint32Array(data) }
    },
  })
}

function updateHighlights() {
  const ed = editor.value
  if (!ed || !model) return
  const text = model.getValue()
  const known = new Set(props.knownTables.map(t => t.toLowerCase()))
  const found = detectRisks(text, known)
  risks.value = found

  // 风险行背景装饰
  const decos: Monaco.editor.IModelDeltaDecoration[] = found.map(r => ({
    range: new monaco.Range(r.startLine + 1, 1, r.endLine + 1, 1),
    options: {
      isWholeLine: true,
      className: r.severity === 'error' ? 'risk-line-error' : r.severity === 'warning' ? 'risk-line-warning' : 'risk-line-info',
    },
  }))
  decorations?.set(decos)

  // 波浪线 + hover 提示
  monaco.editor.setModelMarkers(model, 'sql-risk', found.map(r => ({
    startLineNumber: r.startLine + 1,
    startColumn: model.getPositionAt(r.start).column,
    endLineNumber: r.endLine + 1,
    endColumn: model.getPositionAt(r.end).column,
    message: r.message,
    severity: r.severity === 'error' ? monaco.MarkerSeverity.Error
      : r.severity === 'warning' ? monaco.MarkerSeverity.Warning
      : monaco.MarkerSeverity.Info,
    source: '风险检测',
  })))
}

function reveal(r: RiskHit) {
  const ed = editor.value
  if (!ed) return
  ed.revealLineInCenter(r.startLine + 1)
  ed.setPosition({ lineNumber: r.startLine + 1, column: model.getPositionAt(r.start).column })
  ed.focus()
}

onMounted(async () => {
  monaco = await loadMonaco()
  // 组件可能在 chunk 加载期间被卸载
  if (!containerRef.value) return
  knownTableNames = props.knownTables
  configureMonaco()

  const uri = monaco.Uri.parse(MODEL_URI_PATH)
  model = monaco.editor.getModel(uri)
    || monaco.editor.createModel(props.modelValue, 'sql', uri)
  if (model.getValue() !== props.modelValue) model.setValue(props.modelValue)

  const ed = monaco.editor.create(containerRef.value, {
    model,
    theme: 'sql-visualizer-dark',
    language: 'sql',
    fontSize: 13,
    fontFamily: "'SF Mono', 'Fira Code', 'Consolas', monospace",
    minimap: { enabled: false },
    scrollBeyondLastLine: false,
    automaticLayout: true,
    lineNumbersMinChars: 3,
    fixedOverflowWidgets: true,
    renderLineHighlight: 'line',
    'semanticHighlighting.enabled': true,
    scrollbar: { verticalScrollbarSize: 8, horizontalScrollbarSize: 8 },
  })
  editor.value = ed
  decorations = ed.createDecorationsCollection([])
  loading.value = false

  ed.onDidChangeModelContent(() => {
    emit('update:modelValue', model.getValue())
    clearTimeout(updateTimer)
    updateTimer = setTimeout(updateHighlights, 200)
  })

  updateHighlights()
})

onBeforeUnmount(() => {
  clearTimeout(updateTimer)
  // 模型保留在全局（内容即 store 状态），只销毁编辑器视图
  editor.value?.dispose()
})

// 外部切换模板时同步内容
watch(() => props.modelValue, (v) => {
  if (editor.value && model && v !== model.getValue()) {
    model.setValue(v)
    updateHighlights()
  }
})
// schema 变化后重新触发表名语义着色
watch(() => props.knownTables, (v) => {
  knownTableNames = v
  if (model) {
    ;(model as Monaco.editor.ITextModel & { tokenization?: { resetTokenization?: () => void } }).tokenization?.resetTokenization?.()
  }
}, { deep: true })

defineExpose({ refreshHighlights: () => updateHighlights() })
</script>
