/**
 * Lightweight SQL syntax highlighting, formatting, autocomplete suggestions,
 * clipboard export formatting, and line-level LCS diff helpers for the renderer.
 */
import type { DbKind } from './types.ts'

export const SQL_KEYWORDS = [
  'SELECT', 'FROM', 'WHERE', 'JOIN', 'LEFT', 'RIGHT', 'INNER', 'OUTER', 'FULL', 'ON', 'AS',
  'GROUP', 'BY', 'HAVING', 'ORDER', 'ASC', 'DESC', 'LIMIT', 'OFFSET', 'FETCH', 'NEXT', 'ROWS', 'ONLY',
  'INSERT', 'INTO', 'VALUES', 'UPDATE', 'SET', 'DELETE', 'CREATE', 'ALTER', 'DROP', 'TRUNCATE',
  'TABLE', 'VIEW', 'INDEX', 'UNIQUE', 'PRIMARY', 'KEY', 'FOREIGN', 'REFERENCES', 'CONSTRAINT', 'CHECK',
  'DATABASE', 'SCHEMA', 'SEQUENCE', 'FUNCTION', 'PROCEDURE', 'TRIGGER', 'PACKAGE',
  'BEGIN', 'END', 'DECLARE', 'COMMIT', 'ROLLBACK', 'START', 'TRANSACTION', 'EXPLAIN',
  'AND', 'OR', 'NOT', 'IN', 'IS', 'NULL', 'LIKE', 'BETWEEN', 'EXISTS', 'CASE', 'WHEN', 'THEN', 'ELSE',
  'DISTINCT', 'UNION', 'ALL', 'WITH', 'COUNT', 'SUM', 'AVG', 'MIN', 'MAX', 'COALESCE', 'IFNULL', 'NVL',
  'SHOW', 'DESCRIBE', 'USE', 'COMMENT', 'DEFAULT', 'AUTO_INCREMENT', 'IDENTITY',
]

const KEYWORD_SET = new Set(SQL_KEYWORDS)

export interface HighlightToken {
  type: 'plain' | 'keyword' | 'string' | 'number' | 'comment' | 'ident'
  text: string
}

/** Tokenize a single SQL line for syntax-colored rendering. */
export function tokenizeSqlLine(line: string): HighlightToken[] {
  const out: HighlightToken[] = []
  let i = 0
  const n = line.length
  while (i < n) {
    const ch = line[i]
    // Line comment
    if ((ch === '-' && line[i + 1] === '-') || ch === '#') {
      out.push({ type: 'comment', text: line.slice(i) })
      break
    }
    // Single-quoted string
    if (ch === "'") {
      let j = i + 1
      while (j < n) {
        if (line[j] === '\\' && j + 1 < n) { j += 2; continue }
        if (line[j] === "'") {
          if (line[j + 1] === "'") { j += 2; continue }
          j++
          break
        }
        j++
      }
      out.push({ type: 'string', text: line.slice(i, j) })
      i = j
      continue
    }
    // Backtick or double-quoted identifier
    if (ch === '`' || ch === '"') {
      let j = i + 1
      while (j < n && line[j] !== ch) j++
      if (j < n) j++
      out.push({ type: 'ident', text: line.slice(i, j) })
      i = j
      continue
    }
    // Number
    if (/[0-9]/.test(ch)) {
      let j = i
      while (j < n && /[0-9.]/.test(line[j])) j++
      out.push({ type: 'number', text: line.slice(i, j) })
      i = j
      continue
    }
    // Word
    if (/[A-Za-z_]/.test(ch)) {
      let j = i
      while (j < n && /[A-Za-z0-9_$]/.test(line[j])) j++
      const w = line.slice(i, j)
      out.push({ type: KEYWORD_SET.has(w.toUpperCase()) ? 'keyword' : 'plain', text: w })
      i = j
      continue
    }
    out.push({ type: 'plain', text: ch })
    i++
  }
  return out
}

/** Simple readable SQL formatter preserving string literals. */
export function formatSql(raw: string): string {
  const strings: string[] = []
  const masked = raw.replace(/'(?:[^'\\]|\\.|'')*'/g, m => {
    strings.push(m)
    return `\0STR${strings.length - 1}\0`
  })
  let s = masked
    .replace(/[ \t]+/g, ' ')
    .replace(/\s*\n\s*/g, ' ')
    .trim()
  const clauses = [
    'SELECT', 'FROM', 'LEFT OUTER JOIN', 'RIGHT OUTER JOIN', 'LEFT JOIN', 'RIGHT JOIN', 'INNER JOIN',
    'FULL JOIN', 'JOIN', 'WHERE', 'GROUP BY', 'HAVING', 'ORDER BY', 'LIMIT', 'OFFSET', 'UNION ALL', 'UNION',
    'SET', 'VALUES', 'ON',
  ]
  for (const kw of clauses) {
    const re = new RegExp(`\\s+(${kw.replace(/ /g, '\\s+')})\\b`, 'gi')
    s = s.replace(re, `\n${kw}`)
  }
  s = s.replace(/\s+(AND|OR)\s+/gi, (_, op) => `\n  ${op.toUpperCase()} `)
  s = s.replace(/;\s*/g, ';\n\n').trim()
  return s.replace(/\0STR(\d+)\0/g, (_, idx) => strings[Number(idx)])
}

/** Format query result rows for clipboard copy. */
export function formatResultCopy(
  mode: 'csv' | 'tsv' | 'insert' | 'markdown',
  columns: string[],
  rows: Array<Array<string | number | boolean | null>>,
  kind: DbKind,
  tableName = 'table_name',
): string {
  if (mode === 'tsv') {
    return [columns.join('\t'), ...rows.map(r => r.map(v => (v === null ? '' : String(v))).join('\t'))].join('\n')
  }
  if (mode === 'csv') {
    const esc = (v: unknown) => {
      if (v === null || v === undefined) return ''
      const s = String(v)
      return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
    }
    return [columns.map(esc).join(','), ...rows.map(r => r.map(esc).join(','))].join('\n')
  }
  if (mode === 'markdown') {
    const esc = (v: unknown) => (v === null || v === undefined ? 'NULL' : String(v).replace(/\|/g, '\\|').replace(/\n/g, ' '))
    const head = `| ${columns.map(esc).join(' | ')} |`
    const sep = `| ${columns.map(() => '---').join(' | ')} |`
    const body = rows.map(r => `| ${r.map(esc).join(' | ')} |`)
    return [head, sep, ...body].join('\n')
  }
  const q = (id: string) => (kind === 'mysql' ? `\`${id.replace(/`/g, '``')}\`` : `"${id.replace(/"/g, '""')}"`)
  const lit = (v: string | number | boolean | null) => {
    if (v === null || v === undefined) return 'NULL'
    if (typeof v === 'number') return String(v)
    if (typeof v === 'boolean') return kind === 'kingbase' ? (v ? 'TRUE' : 'FALSE') : v ? '1' : '0'
    return `'${String(v).replace(/'/g, "''")}'`
  }
  const colList = columns.map(q).join(', ')
  return rows.map(r => `INSERT INTO ${q(tableName)} (${colList}) VALUES (${r.map(lit).join(', ')});`).join('\n')
}

export interface DiffLine {
  kind: 'same' | 'add' | 'del'
  leftNo: number | null
  rightNo: number | null
  text: string
}

/** Line-level LCS diff for DDL comparison in M4. */
export function computeLineDiff(leftText: string, rightText: string): DiffLine[] {
  const a = (leftText || '').split('\n')
  const b = (rightText || '').split('\n')
  const m = a.length
  const n = b.length
  if (m * n > 250000) {
    // Fallback for very large scripts so UI never stalls
    return [
      ...a.map((text, i) => ({ kind: 'del' as const, leftNo: i + 1, rightNo: null, text })),
      ...b.map((text, i) => ({ kind: 'add' as const, leftNo: null, rightNo: i + 1, text })),
    ]
  }
  const dp: number[][] = Array.from({ length: m + 1 }, () => new Array(n + 1).fill(0))
  for (let i = m - 1; i >= 0; i--) {
    for (let j = n - 1; j >= 0; j--) {
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1])
    }
  }
  const out: DiffLine[] = []
  let i = 0
  let j = 0
  while (i < m && j < n) {
    if (a[i] === b[j]) {
      out.push({ kind: 'same', leftNo: i + 1, rightNo: j + 1, text: a[i] })
      i++
      j++
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      out.push({ kind: 'del', leftNo: i + 1, rightNo: null, text: a[i] })
      i++
    } else {
      out.push({ kind: 'add', leftNo: null, rightNo: j + 1, text: b[j] })
      j++
    }
  }
  while (i < m) out.push({ kind: 'del', leftNo: i + 1, rightNo: null, text: a[i++] })
  while (j < n) out.push({ kind: 'add', leftNo: null, rightNo: j + 1, text: b[j++] })
  return out
}

/** Extract the word immediately before the caret for SQL autocomplete. */
export function wordBeforeCaret(text: string, caret: number): string {
  let i = caret
  while (i > 0 && /[A-Za-z0-9_.]/.test(text[i - 1])) i--
  return text.slice(i, caret)
}

export function dbKindShort(kind: DbKind): string {
  return kind === 'mysql' ? 'My' : kind === 'dm' ? 'DM' : kind === 'xugu' ? 'XG' : 'KB'
}

export function dbKindColor(kind: DbKind): 'blue' | 'amber' | 'purple' | 'green' {
  return kind === 'mysql' ? 'blue' : kind === 'dm' ? 'amber' : kind === 'xugu' ? 'green' : 'purple'
}
