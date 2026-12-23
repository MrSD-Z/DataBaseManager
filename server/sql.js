import parserModule from 'node-sql-parser';

const { Parser } = parserModule;

const parser = new Parser();

const DANGEROUS_PATTERN = /\b(DROP|TRUNCATE|ALTER|GRANT|REVOKE|DELETE|UPDATE|INSERT|CREATE)\b/i;
const WRITE_PATTERN = /\b(INSERT|UPDATE|DELETE|DROP|TRUNCATE|ALTER|GRANT|REVOKE|CREATE|MERGE|REPLACE)\b/i;

export function splitStatements(sql, database = 'MySQL') {
  if (!sql || !sql.trim()) return [];
  const dialect = database === 'PostgreSQL' ? 'Postgresql' : 'MySQL';
  const segments = lexicalSplit(sql);

  // Validate each lexical boundary with the mature dialect parser. Unsupported
  // DDL and vendor extensions remain executable rather than being dropped.
  for (const segment of segments) {
    try {
      parser.astify(segment, { database: dialect });
    } catch {
      // Execution will return the database's own readable syntax error.
    }
  }

  return segments;
}

function lexicalSplit(sql) {
  const result = [];
  let start = 0;
  let quote = null;
  let dollarTag = null;
  let lineComment = false;
  let blockComment = 0;

  for (let i = 0; i < sql.length; i += 1) {
    const char = sql[i];
    const next = sql[i + 1];

    if (lineComment) {
      if (char === '\n') lineComment = false;
      continue;
    }
    if (blockComment) {
      if (char === '*' && next === '/') {
        blockComment -= 1;
        i += 1;
      } else if (char === '/' && next === '*') {
        blockComment += 1;
        i += 1;
      }
      continue;
    }
    if (dollarTag) {
      if (sql.startsWith(dollarTag, i)) {
        i += dollarTag.length - 1;
        dollarTag = null;
      }
      continue;
    }
    if (quote) {
      if (char === '\\') {
        i += 1;
      } else if (char === quote) {
        if (next === quote) i += 1;
        else quote = null;
      }
      continue;
    }

    if (char === '-' && next === '-') {
      lineComment = true;
      i += 1;
    } else if (char === '/' && next === '*') {
      blockComment = 1;
      i += 1;
    } else if (char === "'" || char === '"' || char === '`') {
      quote = char;
    } else if (char === '$') {
      const match = sql.slice(i).match(/^\$[A-Za-z_][A-Za-z0-9_]*\$|^\$\$/);
      if (match) {
        dollarTag = match[0];
        i += dollarTag.length - 1;
      }
    } else if (char === ';') {
      const segment = sql.slice(start, i + 1).trim();
      if (segment) result.push(segment);
      start = i + 1;
    }
  }

  const trailing = sql.slice(start).trim();
  if (trailing) result.push(trailing);
  return result;
}

export function analyzeStatement(sql) {
  const dangerous = DANGEROUS_PATTERN.test(sql);
  const write = WRITE_PATTERN.test(sql);
  const firstWord = sql.trim().split(/\s+/)[0]?.replace(/[^\w]/g, '').toUpperCase() || 'UNKNOWN';
  return {
    dangerous,
    write,
    type: firstWord
  };
}

export function isQueryStatement(sql) {
  return /^\s*(SELECT|WITH|SHOW|TABLE|VALUES|EXPLAIN|DESCRIBE|DESC)\b/i.test(sql);
}

export function buildBoundedQuery(sql, database = 'MySQL', maxRows = 1000) {
  const dialect = database === 'PostgreSQL' ? 'Postgresql' : 'MySQL';
  const opt = { database: dialect };

  try {
    const ast = parser.astify(sql, opt);
    const statement = Array.isArray(ast) ? ast[0] : ast;
    if (!statement || statement.type !== 'select') {
      return {
        bounded: false,
        sql,
        reason: '该语句无法通过已确认的 AST 安全限制查询行数'
      };
    }

    const existingLimit = extractLimitValue(statement.limit);
    const targetLimit = maxRows + 1;
    if (existingLimit != null && existingLimit <= targetLimit) {
      return { bounded: true, sql, rewritten: false };
    }

    rewriteLimitAst(statement.limit, targetLimit);
    if (!statement.limit) {
      statement.limit = {
        separator: '',
        value: [{ type: 'number', value: String(targetLimit) }]
      };
    }
    return {
      bounded: true,
      sql: parser.sqlify(statement, opt),
      rewritten: true
    };
  } catch {
    return {
      bounded: false,
      sql,
      reason: '该查询无法被成熟 SQL AST 安全解析或限制'
    };
  }
}

function extractLimitValue(limit) {
  if (!limit) return null;
  if (Array.isArray(limit.value)) {
    if (limit.seperator === ',') {
      const rowCount = limit.value[1];
      if (rowCount?.value != null) {
        const numeric = Number(rowCount.value);
        return Number.isFinite(numeric) ? numeric : null;
      }
    }
    if (limit.seperator === 'offset') {
      const rowCount = limit.value[0];
      if (rowCount?.value != null) {
        const numeric = Number(rowCount.value);
        return Number.isFinite(numeric) ? numeric : null;
      }
    }
    const first = limit.value.find((item) => item?.type === 'number');
    if (first?.value != null) {
      const numeric = Number(first.value);
      return Number.isFinite(numeric) ? numeric : null;
    }
  }
  if (limit.value?.value != null) {
    const numeric = Number(limit.value.value);
    return Number.isFinite(numeric) ? numeric : null;
  }
  const numeric = Number(limit.value);
  return Number.isFinite(numeric) ? numeric : null;
}

function rewriteLimitAst(limit, targetLimit) {
  if (!limit || !Array.isArray(limit.value)) return;

  if (limit.seperator === ',') {
    const offset = limit.value[0];
    limit.value = [
      offset || { type: 'number', value: '0' },
      { type: 'number', value: String(targetLimit) }
    ];
  } else if (limit.seperator === 'offset') {
    const offset = limit.value[1];
    limit.value = [
      { type: 'number', value: String(targetLimit) },
      offset || { type: 'number', value: '0' }
    ];
  } else {
    limit.value = [{ type: 'number', value: String(targetLimit) }];
  }
}

export function summarizeBoundedRows(rows, maxRows) {
  const allRows = Array.isArray(rows) ? rows : [];
  return {
    rows: allRows.slice(0, maxRows),
    rowCount: Math.min(allRows.length, maxRows),
    truncated: allRows.length > maxRows
  };
}

export function normalizeDatabaseError(error) {
  const code = error?.code || error?.errno || 'DB_ERROR';
  let message = error?.message || String(error);

  const rules = [
    ['ECONNREFUSED', '无法连接到数据库，请检查主机、端口和网络。'],
    ['ETIMEDOUT', '连接数据库超时，请检查网络或增加连接超时时间。'],
    ['EHOSTUNREACH', '数据库主机不可达，请检查主机地址和网络。'],
    ['ER_ACCESS_DENIED_ERROR', '数据库拒绝访问，请检查用户名、密码和权限。'],
    ['28P01', '数据库拒绝访问，请检查用户名、密码和权限。'],
    ['3D000', '指定的数据库不存在，请检查数据库名。'],
    ['42P01', 'SQL 引用了不存在的表或视图。'],
    ['ER_NO_SUCH_TABLE', 'SQL 引用了不存在的表或视图。'],
    ['ER_PARSE_ERROR', 'SQL 语法错误，请检查语句。'],
    ['42601', 'SQL 语法错误，请检查语句。']
  ];

  for (const [key, chinese] of rules) {
    if (String(code).includes(key) || message.includes(key)) message = chinese;
  }

  return { code: String(code), message };
}
