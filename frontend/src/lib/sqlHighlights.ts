// SQL 编辑过程中的实时高亮信息：表名识别 + 风险语句检测。
// 所有检测在输入时（分析前）本地完成，不依赖 parseSQL 的执行计划。

export type Severity = 'error' | 'warning' | 'info'

export interface TableRef {
  /** 标识符本身（不含 schema 前缀） */
  name: string
  start: number
  end: number
  /** 是否在已知 schema 中存在 */
  known: boolean
}

export interface RiskHit {
  severity: Severity
  message: string
  start: number
  end: number
  startLine: number
  endLine: number
}

interface Statement {
  sql: string
  offset: number
}

/** 按分号拆分语句，跳过字符串/注释中的分号，并记录每条语句在原文中的偏移 */
export function splitStatements(text: string): Statement[] {
  const stmts: Statement[] = []
  let start = 0
  let i = 0
  const push = (end: number) => {
    const sql = text.slice(start, end)
    if (sql.trim()) stmts.push({ sql, offset: start })
  }
  while (i < text.length) {
    const c = text[i]
    if (c === "'" || c === '"' || c === '`') {
      const quote = c
      i++
      while (i < text.length && text[i] !== quote) {
        if (text[i] === '\\') i++
        i++
      }
      i++
    } else if (c === '-' && text[i + 1] === '-') {
      while (i < text.length && text[i] !== '\n') i++
    } else if (c === '/' && text[i + 1] === '*') {
      i += 2
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i++
      i += 2
    } else if (c === ';') {
      push(i)
      start = i + 1
      i++
    } else {
      i++
    }
  }
  push(text.length)
  return stmts
}

/** 将字符串字面量与注释替换为空格，保留长度与换行，避免误判 */
function maskLiterals(sql: string): string {
  let out = ''
  let i = 0
  while (i < sql.length) {
    const c = sql[i]
    if (c === "'" || c === '"' || c === '`') {
      const quote = c
      out += ' '
      i++
      while (i < sql.length && sql[i] !== quote) {
        out += sql[i] === '\n' ? '\n' : ' '
        if (sql[i] === '\\') { out += sql[i + 1] === '\n' ? '\n' : ' '; i++ }
        i++
      }
      if (i < sql.length) { out += ' '; i++ }
    } else if (c === '-' && sql[i + 1] === '-') {
      while (i < sql.length && sql[i] !== '\n') { out += ' '; i++ }
    } else if (c === '/' && sql[i + 1] === '*') {
      out += '  '
      i += 2
      while (i < sql.length && !(sql[i] === '*' && sql[i + 1] === '/')) {
        out += sql[i] === '\n' ? '\n' : ' '
        i++
      }
      if (i < sql.length) { out += '  '; i += 2 }
    } else {
      out += c
      i++
    }
  }
  return out
}

/** 在整个文本中找出 FROM/JOIN/INTO/UPDATE 后的表名引用 */
export function findTableRefs(text: string, knownTables: Set<string>): TableRef[] {
  const masked = maskLiterals(text)
  const refs: TableRef[] = []
  const seen = new Set<number>()

  // CTE（WITH name AS (...)）定义的名称在后续 FROM 中引用时不算未知表
  const cteNames = new Set<string>()
  const cteRe = /\b(?:WITH|,)\s+([a-zA-Z_]\w*)\s+AS\s*\(/gi
  let cm: RegExpExecArray | null
  while ((cm = cteRe.exec(masked))) cteNames.add(cm[1].toLowerCase())
  // 子查询别名：FROM (SELECT ...) AS alias / FROM (...) alias
  const derivedAliases = new Set<string>()
  const derivedRe = /\)\s*(?:AS\s+)?([a-zA-Z_]\w*)/gi
  while ((cm = derivedRe.exec(masked))) {
    if (!/^(WHERE|GROUP|ORDER|HAVING|LIMIT|ON|AND|OR|UNION|JOIN|INNER|LEFT|RIGHT|FULL|CROSS|SELECT|FROM)$/i.test(cm[1])) {
      derivedAliases.add(cm[1].toLowerCase())
    }
  }

  const pushRef = (start: number, end: number) => {
    if (seen.has(start)) return
    seen.add(start)
    const raw = masked.slice(start, end)
    const dot = raw.lastIndexOf('.')
    const name = (dot >= 0 ? raw.slice(dot + 1) : raw).replace(/[[\]`"]/g, '').toLowerCase()
    if (!/^[a-z_]\w*$/.test(name)) return
    const known = knownTables.has(name) || cteNames.has(name) || derivedAliases.has(name)
    refs.push({ name, start, end, known })
  }

  // 逐个子句扫描：找到关键字后读取其后的限定标识符
  const clauseRe = /\b(?:FROM|JOIN|INTO|UPDATE)\s+/gi
  let cm2: RegExpExecArray | null
  while ((cm2 = clauseRe.exec(masked))) {
    const rest = masked.slice(clauseRe.lastIndex)
    // 支持 schema.table / [table] / `table` / "table"
    const idMatch = /^([a-zA-Z_][\w$]*(?:\s*\.\s*(?:[a-zA-Z_][\w$]*|\[[^\]]+\]|`[^`]+`|"[^"]+"))?)/.exec(rest)
    if (idMatch) {
      const s = clauseRe.lastIndex + idMatch.index
      pushRef(s, s + idMatch[1].length)
    }
    // FROM a, b, c：沿逗号继续读取（跳过别名，遇保留字停止）
    if (/^\s*FROM\b/i.test(masked.slice(cm2.index))) {
      let p = clauseRe.lastIndex + (idMatch?.[0].length || 0)
      while (true) {
        const tail = masked.slice(p)
        const comma = /^\s*(?:[a-zA-Z_][\w$]*)?\s*,\s*/.exec(tail)
        if (!comma) break
        p += comma[0].length
        const nextId = /^([a-zA-Z_][\w$]*)/.exec(masked.slice(p))
        if (nextId && !/^(WHERE|GROUP|ORDER|HAVING|LIMIT|OFFSET|ON|UNION|JOIN|INNER|LEFT|RIGHT|FULL|CROSS)$/i.test(nextId[1])) {
          pushRef(p, p + nextId[1].length)
          p += nextId[1].length
        } else {
          break
        }
      }
    }
  }
  return refs.sort((a, b) => a.start - b.start)
}

function lineRange(text: string, start: number, end: number) {
  let startLine = 0
  for (let i = 0; i < start; i++) if (text[i] === '\n') startLine++
  let endLine = startLine
  for (let i = start; i < end; i++) if (text[i] === '\n') endLine++
  return { startLine, endLine }
}

/** 实时风险检测：返回所有命中（偏移基于整条 SQL 文本） */
export function detectRisks(text: string, knownTables: Set<string>): RiskHit[] {
  const hits: RiskHit[] = []
  if (!text.trim()) return hits

  const add = (
    severity: Severity,
    message: string,
    start: number,
    end: number,
    stmt: Statement,
  ) => {
    const absStart = stmt.offset + start
    const absEnd = stmt.offset + end
    hits.push({ severity, message, start: absStart, end: absEnd, ...lineRange(text, absStart, absEnd) })
  }

  for (const stmt of splitStatements(text)) {
    const s = stmt.sql
    const masked = maskLiterals(s)
    const head = s.trimStart()
    const headOffset = s.length - head.length
    const upperHead = head.toUpperCase()
    const stmtType =
      upperHead.startsWith('SELECT') || upperHead.startsWith('WITH') ? 'SELECT' :
      upperHead.startsWith('UPDATE') ? 'UPDATE' :
      upperHead.startsWith('DELETE') ? 'DELETE' :
      upperHead.startsWith('INSERT') ? 'INSERT' :
      upperHead.startsWith('DROP') ? 'DROP' :
      upperHead.startsWith('TRUNCATE') ? 'TRUNCATE' : 'OTHER'

    const kw = (word: string) => new RegExp(`\\b${word}\\b`, 'i').test(masked)
    const kwRange = (word: string): [number, number] => {
      const m = new RegExp(`\\b${word}\\b`, 'i').exec(masked)
      return m ? [m.index, m.index + m[0].length] : [headOffset, headOffset + 1]
    }

    // —— 高危：DROP / TRUNCATE ——
    if (stmtType === 'DROP') {
      const m = /\bDROP\b[^;]*?\bTABLE\b[^;]*/i.exec(masked)
      if (m) {
        const safe = /\bIF\s+EXISTS\b/i.test(m[0])
        add('error', `DROP TABLE 会删除整张表${safe ? '' : '（未使用 IF EXISTS）'}，执行前请务必确认环境与备份`, m.index, m.index + m[0].length, stmt)
      }
    }
    if (stmtType === 'TRUNCATE') {
      const [a, b] = kwRange('TRUNCATE')
      add('error', 'TRUNCATE 会清空整表且通常不可回滚，请确认操作环境', a, b, stmt)
    }

    // —— 高危：UPDATE / DELETE 缺少 WHERE ——
    if ((stmtType === 'UPDATE' || stmtType === 'DELETE') && !kw('WHERE')) {
      const verb = stmtType === 'UPDATE' ? 'UPDATE' : 'DELETE'
      const [a, b] = kwRange(verb)
      add('error', `${verb} 语句没有 WHERE 条件，将影响表中的全部行`, a, b, stmt)
    }

    const hasWhere = kw('WHERE')

    // —— SELECT * ——
    const starRe = /\bSELECT\s+((?:DISTINCT|ALL)\s+)?\*+/gi
    let sm: RegExpExecArray | null
    while ((sm = starRe.exec(masked))) {
      add('warning', 'SELECT * 会读取全部列，增加 IO 与网络开销，建议明确指定需要的列', sm.index, sm.index + sm[0].length, stmt)
    }

    // —— LIKE 前缀通配符 ——
    const likeRe = /\bLIKE\s*(?:'((?:''|[^'])*)'|"([^"]*)"|`([^`]*)`)?/gi
    let lm: RegExpExecArray | null
    while ((lm = likeRe.exec(masked))) {
      // 字面量已被 mask，需要从原文取值
      const raw = s.slice(lm.index, lm.index + lm[0].length).toUpperCase()
      const pat = /'(?:''|[^'])*'|"[^"]*"|`[^`]*`/.exec(raw)?.[0] ?? ''
      const inner = pat.slice(1, -1).replace(/''/g, "'")
      if (inner.startsWith('%') || inner.startsWith('_')) {
        add('warning', `前缀通配符 LIKE '${inner}' 无法利用 B-Tree 索引，会导致全表扫描`, lm.index, lm.index + lm[0].length, stmt)
      }
    }

    // —— WHERE 中对索引列使用函数（破坏 SARGability）——
    const funcWhereRe = /\bWHERE\b[\s\S]*?\b(YEAR|MONTH|DAY|DATE|DATE_FORMAT|SUBSTR(?:ING)?|TRIM|UPPER|LOWER|COALESCE|CAST|CONCAT)\s*\(/gi
    let fm: RegExpExecArray | null
    while ((fm = funcWhereRe.exec(masked))) {
      add('warning', `在 WHERE 条件中对列使用函数 ${fm[1].toUpperCase()}()，索引将失效，考虑改写为范围比较或函数索引`, fm.index + fm[0].lastIndexOf(fm[1]), fm.index + fm[0].length, stmt)
    }
    // 形如 WHERE function(col) = ... 但函数名不在上表的通用兜底
    const genericFuncRe = /\bWHERE\b[^;]*?\b[a-zA-Z_]\w*\s*\(\s*[a-zA-Z_]\w*(?:\s*\.\s*[a-zA-Z_]\w*)?\s*\)\s*(=|>|<|>=|<=|<>|!=)/gi
    while ((fm = genericFuncRe.exec(masked))) {
      const a = fm.index, b = fm.index + fm[0].length
      const duplicated = hits.some(h =>
        h.start >= stmt.offset + a - 2 && h.start <= stmt.offset + b && h.message.includes('索引将失效'))
      if (!duplicated) {
        add('info', 'WHERE 对列进行函数/表达式计算，可能无法走索引', a, b, stmt)
      }
    }

    // —— OR 条件 ——
    if (/\bWHERE\b[\s\S]*\bOR\b/i.test(masked)) {
      const m = /\bOR\b/i.exec(masked.slice(masked.search(/\bWHERE\b/i)))
      if (m) {
        const base = masked.search(/\bWHERE\b/i) + m.index
        add('info', 'OR 连接的条件可能无法同时利用索引，可考虑改写为 UNION ALL 或 IN 列表', base, base + 2, stmt)
      }
    }

    // —— ORDER BY RAND() ——
    const randRe = /\bORDER\s+BY\s+RAND\s*\(/gi
    let rm: RegExpExecArray | null
    while ((rm = randRe.exec(masked))) {
      add('warning', 'ORDER BY RAND() 需要为全部行计算随机值并排序，数据量大时代价极高', rm.index, rm.index + rm[0].length, stmt)
    }

    // —— JOIN 数量 ——
    const joinCount = (masked.match(/\bJOIN\b/gi) || []).length
    if (joinCount > 3) {
      const [a, b] = kwRange('JOIN')
      add('warning', `查询包含 ${joinCount} 个 JOIN，连接表过多（>3），考虑拆分查询或冗余字段`, a, b, stmt)
    }

    // —— CROSS JOIN ——
    const crossRe = /\bCROSS\s+JOIN\b/gi
    let cm: RegExpExecArray | null
    while ((cm = crossRe.exec(masked))) {
      add('warning', 'CROSS JOIN 产生笛卡尔积，结果集可能急剧膨胀', cm.index, cm.index + cm[0].length, stmt)
    }

    if (stmtType === 'SELECT') {
      // —— 无 WHERE 且无聚合 ——
      if (!hasWhere && !/\bGROUP\s+BY\b/i.test(masked)) {
        // 纯聚合（SELECT COUNT(*) FROM t）风险较低，仅 info
        const isPureAggregate = /\bSELECT\b\s+(?:COUNT|SUM|AVG|MIN|MAX)\s*\(/i.test(masked) && joinCount === 0
        const [a, b] = kwRange('SELECT')
        add(isPureAggregate ? 'info' : 'warning', isPureAggregate ? '聚合查询将扫描全表，数据量大时注意成本' : '查询没有 WHERE 条件，将扫描全表', a, b, stmt)
      }
      // —— 无 LIMIT ——
      if (!kw('LIMIT')) {
        // 标记在语句开头的动词上，避免落在结尾分号/随机字符
        const lead = /\b(SELECT|WITH)\b/i.exec(masked)
        const a = lead ? lead.index : headOffset
        add('info', '未设置 LIMIT，结果集过大时会占用大量内存与网络带宽', a, a + (lead ? lead[0].length : 1), stmt)
      }
    }

    // —— 引用了不存在的表 ——
    for (const ref of findTableRefs(s, knownTables)) {
      if (!ref.known) {
        add('error', `表 "${ref.name}" 不在当前数据库 Schema 中，请检查表名拼写或所在库`, ref.start, ref.end, stmt)
      }
    }
  }

  return hits.sort((a, b) => a.start - b.start)
}
