// @ts-check
/**
 * Dialect-aware SQL script splitter.
 *
 * Handles:
 *  - single-quoted strings ('...' with '' or MySQL \' escapes)
 *  - double-quoted identifiers ("...") and MySQL backtick identifiers (`...`)
 *  - line comments (-- ..., MySQL # ...) and block comments (/* ... *\/)
 *  - PostgreSQL / Kingbase dollar-quoted strings ($tag$...$tag$)
 *  - MySQL `DELIMITER <tok>` directive
 *  - DM / Kingbase PL/SQL blocks (`BEGIN ... END;` / `DECLARE ... BEGIN ... END;` / `CREATE [OR REPLACE] PROCEDURE|FUNCTION|TRIGGER|PACKAGE ...`)
 *    and standalone SQL*Plus / DM `/` terminator lines.
 */

/**
 * @typedef {import('../../../src/core/types.ts').DbKind} DbKind
 * @typedef {{ sql: string, startLine: number, endLine: number }} SplitStatement
 */

/**
 * Split a SQL script into executable statements with 1-based line ranges.
 * @param {string} script
 * @param {DbKind} kind
 * @returns {SplitStatement[]}
 */
export function splitStatements(script, kind = 'mysql') {
  if (!script) return []
  const text = script.replace(/\r\n/g, '\n').replace(/\r/g, '\n')
  if (kind === 'mysql') return splitMysql(text)
  return splitPlsqlStyle(text, kind)
}

/** @param {string} text @returns {SplitStatement[]} */
function splitMysql(text) {
  /** @type {SplitStatement[]} */
  const out = []
  let delimiter = ';'
  let buf = ''
  let stmtStartLine = 1
  let line = 1
  let i = 0
  const n = text.length

  const push = (/** @type {number} */ endLine) => {
    const trimmed = buf.trim()
    if (trimmed && !isOnlyComments(trimmed, 'mysql')) {
      const leadLines = countLeadingBlankOrCommentLines(buf)
      out.push({ sql: trimmed, startLine: stmtStartLine + leadLines, endLine })
    }
    buf = ''
    stmtStartLine = endLine
  }

  while (i < n) {
    // Check DELIMITER directive at line start when buffer is empty/whitespace.
    if ((i === 0 || text[i - 1] === '\n') && /^\s*$/.test(buf)) {
      const rest = text.slice(i)
      const m = /^[ \t]*DELIMITER[ \t]+(\S+)[ \t]*(?:\n|$)/i.exec(rest)
      if (m) {
        delimiter = m[1]
        i += m[0].length
        if (m[0].endsWith('\n')) line++
        stmtStartLine = line
        continue
      }
    }

    const ch = text[i]
    const next = text[i + 1]

    // Line comment: -- (standard requires whitespace/control/EOL after --) or #
    if ((ch === '-' && next === '-' && (i + 2 >= n || /[\s]/.test(text[i + 2]))) || ch === '#') {
      const nl = text.indexOf('\n', i)
      const end = nl < 0 ? n : nl
      buf += text.slice(i, end)
      i = end
      continue
    }
    // Block comment /* ... */ (keep conditional comments /*!...*/)
    if (ch === '/' && next === '*') {
      const close = text.indexOf('*/', i + 2)
      const end = close < 0 ? n : close + 2
      const chunk = text.slice(i, end)
      buf += chunk
      line += countNewlines(chunk)
      i = end
      continue
    }
    // Quoted strings / identifiers
    if (ch === "'" || ch === '"' || ch === '`') {
      const q = ch
      buf += ch
      i++
      while (i < n) {
        const c = text[i]
        buf += c
        if (c === '\n') line++
        if (q !== '`' && c === '\\' && i + 1 < n) {
          i++
          buf += text[i]
          if (text[i] === '\n') line++
          i++
          continue
        }
        if (c === q) {
          if (text[i + 1] === q) {
            i++
            buf += text[i]
            i++
            continue
          }
          i++
          break
        }
        i++
      }
      continue
    }
    // Delimiter match
    if (delimiter && text.startsWith(delimiter, i)) {
      push(line)
      i += delimiter.length
      if (text[i] === '\n') {
        line++
        i++
        stmtStartLine = line
      }
      continue
    }

    buf += ch
    if (ch === '\n') {
      line++
      if (!buf.trim()) stmtStartLine = line
    }
    i++
  }
  push(line)
  return out
}

/** @param {string} text @param {DbKind} kind @returns {SplitStatement[]} */
function splitPlsqlStyle(text, kind) {
  /** @type {SplitStatement[]} */
  const out = []
  let buf = ''
  let stmtStartLine = 1
  let line = 1
  let i = 0
  const n = text.length

  // Track PL/SQL block nesting for DM / Kingbase Oracle-mode blocks.
  let plsqlMode = false
  let blockDepth = 0
  // Inside a block, END IF / END LOOP / END CASE / END REPEAT do not decrement blockDepth.
  let afterEnd = false
  /** @type {string | null} */
  let pendingDollar = null
  let sawDollar = false
  let expectBlockAfterAs = false

  const reset = (/** @type {number} */ nextLine) => {
    buf = ''
    stmtStartLine = nextLine
    plsqlMode = false
    blockDepth = 0
    afterEnd = false
    sawDollar = false
    expectBlockAfterAs = false
  }

  const push = (/** @type {number} */ endLine) => {
    let trimmed = buf.trim()
    // Strip a trailing standalone "/" if accidentally attached
    if (trimmed === '/') {
      reset(endLine)
      return
    }
    if (trimmed && !isOnlyComments(trimmed, kind)) {
      const leadLines = countLeadingBlankOrCommentLines(buf)
      out.push({ sql: trimmed, startLine: stmtStartLine + leadLines, endLine })
    }
    reset(endLine)
  }

  while (i < n) {
    const ch = text[i]
    const next = text[i + 1]

    // Standalone `/` terminator line (DM / Oracle style) — consume even if previous END; already flushed buf.
    if (!pendingDollar && (i === 0 || text[i - 1] === '\n')) {
      const rest = text.slice(i)
      const slash = /^[ \t]*\/[ \t]*(?:\n|$)/.exec(rest)
      if (slash) {
        if (buf.trim()) push(line)
        i += slash[0].length
        if (slash[0].endsWith('\n')) line++
        stmtStartLine = line
        continue
      }
    }

    // Dollar-quoted string ($tag$...$tag$) for Kingbase / PG
    if (pendingDollar) {
      const close = text.indexOf(pendingDollar, i)
      if (close < 0) {
        const chunk = text.slice(i)
        buf += chunk
        line += countNewlines(chunk)
        i = n
      } else {
        const chunk = text.slice(i, close + pendingDollar.length)
        buf += chunk
        line += countNewlines(chunk)
        i = close + pendingDollar.length
        pendingDollar = null
      }
      continue
    }

    // Comments
    if (ch === '-' && next === '-') {
      const nl = text.indexOf('\n', i)
      const end = nl < 0 ? n : nl
      buf += text.slice(i, end)
      i = end
      continue
    }
    if (ch === '/' && next === '*') {
      const close = text.indexOf('*/', i + 2)
      const end = close < 0 ? n : close + 2
      const chunk = text.slice(i, end)
      buf += chunk
      line += countNewlines(chunk)
      i = end
      continue
    }
    // Single-quoted string (Oracle/PG/DM: '' escapes single quote)
    if (ch === "'") {
      buf += ch
      i++
      while (i < n) {
        const c = text[i]
        buf += c
        if (c === '\n') line++
        if (c === "'") {
          if (text[i + 1] === "'") {
            i++
            buf += text[i]
            i++
            continue
          }
          i++
          break
        }
        i++
      }
      continue
    }
    // Double-quoted identifier
    if (ch === '"') {
      buf += ch
      i++
      while (i < n) {
        const c = text[i]
        buf += c
        if (c === '\n') line++
        if (c === '"') {
          if (text[i + 1] === '"') {
            i++
            buf += text[i]
            i++
            continue
          }
          i++
          break
        }
        i++
      }
      continue
    }
    // Dollar quote start
    if (ch === '$' && kind === 'kingbase') {
      const m = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/.exec(text.slice(i))
      if (m) {
        pendingDollar = m[0]
        sawDollar = true
        buf += m[0]
        i += m[0].length
        continue
      }
    }

    // Track keywords for PL/SQL block nesting
    if (/[A-Za-z_]/.test(ch)) {
      let j = i
      while (j < n && /[A-Za-z0-9_$]/.test(text[j])) j++
      const word = text.slice(i, j).toUpperCase()
      const hadOnlyComments = isOnlyComments(buf, kind)

      if (afterEnd) {
        if (word === 'IF' || word === 'LOOP' || word === 'CASE' || word === 'REPEAT' || word === 'WHILE') {
          // Control structure end, does not close BEGIN block.
          afterEnd = false
        } else {
          // Identifier after END (e.g. END proc_name;) or unrelated keyword — block closed.
          if (blockDepth > 0) blockDepth--
          afterEnd = false
        }
      } else if (hadOnlyComments && (word === 'DECLARE' || word === 'BEGIN')) {
        plsqlMode = true
        if (word === 'BEGIN') blockDepth = 1
      } else if (word === 'CREATE') {
        expectBlockAfterAs = true
      } else if (expectBlockAfterAs && (word === 'PROCEDURE' || word === 'FUNCTION' || word === 'TRIGGER' || word === 'PACKAGE')) {
        plsqlMode = true
        expectBlockAfterAs = false
      } else if (plsqlMode && word === 'BEGIN') {
        blockDepth++
      } else if (plsqlMode && word === 'END') {
        afterEnd = true
      } else if (plsqlMode && blockDepth === 0 && (word === 'CASE')) {
        // Standalone CASE outside BEGIN shouldn't enter block
      }

      buf += text.slice(i, j)
      i = j
      continue
    }

    // Semicolon handling
    if (ch === ';') {
      buf += ch
      i++
      if (afterEnd) {
        if (blockDepth > 0) blockDepth--
        afterEnd = false
      }
      if (!plsqlMode || (sawDollar && !pendingDollar && blockDepth === 0)) {
        push(line)
      } else if (blockDepth === 0 && /\bEND(?:\s+[A-Za-z0-9_."$]+)?\s*;\s*$/i.test(stripTrailingComments(buf))) {
        // Top-level PL/SQL block finished.
        push(line)
      }
      if (text[i] === '\n' && !buf) {
        line++
        i++
        stmtStartLine = line
      }
      continue
    }

    buf += ch
    if (ch === '\n') {
      line++
      if (!buf.trim()) stmtStartLine = line
    }
    i++
  }

  push(line)
  return out
}

/** @param {string} s */
function countNewlines(s) {
  let c = 0
  for (let i = 0; i < s.length; i++) if (s[i] === '\n') c++
  return c
}

/** @param {string} buf */
function countLeadingBlankOrCommentLines(buf) {
  const lines = buf.split('\n')
  let skip = 0
  let inBlock = false
  for (const raw of lines) {
    const t = raw.trim()
    if (!t) {
      skip++
      continue
    }
    if (inBlock) {
      skip++
      if (t.includes('*/')) inBlock = false
      continue
    }
    if (t.startsWith('/*')) {
      skip++
      if (!t.includes('*/')) inBlock = true
      continue
    }
    if (t.startsWith('--') || t.startsWith('#')) {
      skip++
      continue
    }
    break
  }
  return skip
}

/** @param {string} s @param {DbKind} kind */
function isOnlyComments(s, kind) {
  let stripped = s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/--[^\n]*/g, '')
  if (kind === 'mysql') stripped = stripped.replace(/#[^\n]*/g, '')
  return stripped.trim().length === 0
}

/** @param {string} s */
function stripTrailingComments(s) {
  return s.replace(/\/\*[\s\S]*?\*\/\s*$/g, '').trim()
}

/**
 * Find the statement under a 1-based cursor line (or the first statement if outside).
 * @param {string} script
 * @param {DbKind} kind
 * @param {number} cursorLine
 * @returns {SplitStatement | null}
 */
export function statementAtLine(script, kind, cursorLine) {
  const stmts = splitStatements(script, kind)
  if (!stmts.length) return null
  return stmts.find(s => cursorLine >= s.startLine && cursorLine <= s.endLine) || stmts[stmts.length - 1]
}

/**
 * Classify a SQL statement for production safety checks (D06).
 * @param {string} sql
 * @returns {{ kind: 'read' | 'dml' | 'ddl' | 'tx', dangerous: boolean, reasons: string[] }}
 */
export function classifySqlSafety(sql) {
  const cleaned = sql
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/--[^\n]*/g, ' ')
    .replace(/'(?:[^'\\]|\\.|'')*'/g, "''")
    .trim()
  const upper = cleaned.toUpperCase()
  const reasons = []

  if (/^(COMMIT|ROLLBACK|START\s+TRANSACTION|BEGIN|SAVEPOINT|RELEASE\s+SAVEPOINT|SET\s+AUTOCOMMIT)\b/.test(upper)) {
    return { kind: 'tx', dangerous: false, reasons: [] }
  }
  if (/^(SELECT|WITH|SHOW|DESCRIBE|DESC|EXPLAIN|PRAGMA)\b/.test(upper)) {
    // SELECT ... INTO OUTFILE / FOR UPDATE still treated as read unless DDL
    return { kind: 'read', dangerous: false, reasons: [] }
  }
  if (/^DROP\s+(DATABASE|SCHEMA|TABLE|VIEW|INDEX|TRIGGER|PROCEDURE|FUNCTION|SEQUENCE)\b/.test(upper)) {
    reasons.push('包含 DROP 删除对象操作，数据与结构将无法恢复')
    return { kind: 'ddl', dangerous: true, reasons }
  }
  if (/^TRUNCATE\b/.test(upper)) {
    reasons.push('包含 TRUNCATE 清空整表操作，不可回滚')
    return { kind: 'ddl', dangerous: true, reasons }
  }
  if (/^ALTER\b/.test(upper)) {
    reasons.push('包含 ALTER 修改表/库结构操作，可能引起锁表或数据截断')
    return { kind: 'ddl', dangerous: true, reasons }
  }
  if (/^(CREATE|RENAME|GRANT|REVOKE|COMMENT)\b/.test(upper)) {
    return { kind: 'ddl', dangerous: false, reasons: [] }
  }
  if (/^DELETE\b/.test(upper)) {
    if (!/\bWHERE\b/.test(upper)) {
      reasons.push('DELETE 语句缺少 WHERE 条件，将删除整表数据')
      return { kind: 'dml', dangerous: true, reasons }
    }
    return { kind: 'dml', dangerous: false, reasons: [] }
  }
  if (/^UPDATE\b/.test(upper)) {
    if (!/\bWHERE\b/.test(upper)) {
      reasons.push('UPDATE 语句缺少 WHERE 条件，将修改整表数据')
      return { kind: 'dml', dangerous: true, reasons }
    }
    return { kind: 'dml', dangerous: false, reasons: [] }
  }
  return { kind: 'dml', dangerous: false, reasons: [] }
}
