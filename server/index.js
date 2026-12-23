import express from 'express';
import cors from 'cors';
import multer from 'multer';
import mysql from 'mysql2/promise';
import pg from 'pg';
import iconv from 'iconv-lite';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

import { validateConnection } from './validation.js';
import {
  analyzeStatement,
  buildBoundedQuery,
  isQueryStatement,
  normalizeDatabaseError,
  summarizeBoundedRows,
  splitStatements
} from './sql.js';

const app = express();
const port = Number(process.env.PORT || 3001);
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 }
});
const auditEntries = [];
const MAX_AUDIT_ENTRIES = 500;

app.use(cors());
app.use(express.json({ limit: '12mb' }));

function openConnection(connection) {
  if (connection.type === 'MySQL') {
    return mysql.createConnection({
      host: connection.host,
      port: connection.port,
      user: connection.username,
      password: connection.password,
      database: connection.database,
      connectTimeout: connection.timeoutSeconds * 1000
    });
  }

  const client = new pg.Client({
    host: connection.host,
    port: connection.port,
    user: connection.username,
    password: connection.password,
    database: connection.database,
    connectionTimeoutMillis: connection.timeoutSeconds * 1000
  });
  return client.connect().then(() => client);
}

async function closeConnection(connection) {
  if (connection?.end) await connection.end();
}

function audit(connection, entries) {
  for (const entry of entries) {
    auditEntries.unshift({
      id: `${Date.now()}-${Math.random().toString(16).slice(2)}`,
      time: new Date().toISOString(),
      host: connection.host,
      database: connection.database,
      type: entry.type,
      sqlSummary: entry.sqlSummary,
      status: entry.status
    });
  }
  if (auditEntries.length > MAX_AUDIT_ENTRIES) auditEntries.length = MAX_AUDIT_ENTRIES;
}

app.get('/api/health', (_req, res) => {
  res.json({ ok: true });
});

app.post('/api/connect/test', async (req, res) => {
  const validation = validateConnection(req.body);
  if (validation.errors) return res.status(400).json({ ok: false, errors: validation.errors });

  let db = null;
  try {
    db = await openConnection(validation.value);
    if (validation.value.type === 'PostgreSQL') await db.query('SELECT 1');
    else await db.query('SELECT 1');
    res.json({
      ok: true,
      message: '连接成功',
      target: `${validation.value.type}://${validation.value.host}:${validation.value.port}/${validation.value.database}`
    });
  } catch (error) {
    const normalized = normalizeDatabaseError(error);
    res.status(400).json({ ok: false, error: normalized });
  } finally {
    if (db) await closeConnection(db).catch(() => {});
  }
});

app.post('/api/execute', async (req, res) => {
  const validation = validateConnection(req.body.connection);
  if (validation.errors) return res.status(400).json({ ok: false, errors: validation.errors });

  const sql = String(req.body.sql || '');
  const maxRows = Number(req.body.maxRows ?? 1000);
  const continueOnError = Boolean(req.body.continueOnError);
  const confirmed = Boolean(req.body.confirmed);

  if (!Number.isInteger(maxRows) || maxRows < 1 || maxRows > 10000) {
    return res.status(400).json({ ok: false, errors: ['结果行数上限必须是 1 到 10000'] });
  }

  const statements = splitStatements(sql, validation.value.type);
  if (!statements.length) return res.status(400).json({ ok: false, errors: ['请输入至少一条 SQL'] });

  for (const statement of statements) {
    if (isQueryStatement(statement)) {
      const bounded = buildBoundedQuery(statement, validation.value.type, maxRows);
      if (!bounded.bounded) {
        return res.status(400).json({
          ok: false,
          errors: [`为避免读取大结果集，已拒绝执行：${bounded.reason}`]
        });
      }
    }
  }

  const dangerous = statements
    .map((statement, index) => ({ index: index + 1, statement, analysis: analyzeStatement(statement) }))
    .filter((item) => item.analysis.dangerous);

  if (dangerous.length && !confirmed) {
    return res.status(409).json({
      ok: false,
      confirmationRequired: true,
      dangerousStatements: dangerous.map((item) => ({
        index: item.index,
        type: item.analysis.type,
        summary: item.statement.slice(0, 160)
      }))
    });
  }

  let db = null;
  const results = [];
  const auditEntriesForRun = [];
  try {
    db = await openConnection(validation.value);

    for (let i = 0; i < statements.length; i += 1) {
      const statement = statements[i];
      let executableStatement = statement;
      if (isQueryStatement(statement)) {
        const bounded = buildBoundedQuery(statement, validation.value.type, maxRows);
        executableStatement = bounded.sql;
      }
      const started = process.hrtime.bigint();
      try {
        let output;
        if (validation.value.type === 'MySQL') {
          const [rows, fields] = await db.query(executableStatement);
          const isRows = Array.isArray(rows);
          if (isRows) {
            const summarized = summarizeBoundedRows(rows, maxRows);
            output = {
                status: 'success',
                query: true,
                columns: (fields || []).map((field) => field.name),
                rows: summarized.rows,
                affectedRows: null,
                rowCount: summarized.rowCount,
                truncated: summarized.truncated
            };
          } else {
            output = {
                status: 'success',
                query: false,
                columns: [],
                rows: [],
                affectedRows: rows.affectedRows ?? null,
                rowCount: null,
                truncated: false
            };
          }
        } else {
          const result = await db.query(executableStatement);
          const hasColumns = Boolean(result.fields?.length);
          const isSelect = /^\s*(SELECT|WITH)/i.test(statement);
          if (hasColumns || isSelect) {
            const summarized = summarizeBoundedRows(result.rows, maxRows);
            output = {
                status: 'success',
                query: true,
                columns: (result.fields || []).map((field) => field.name),
                rows: summarized.rows,
                affectedRows: null,
                rowCount: summarized.rowCount,
                truncated: summarized.truncated
            };
          } else {
            output = {
                status: 'success',
                query: false,
                columns: [],
                rows: [],
                affectedRows: result.rowCount ?? null,
                rowCount: null,
                truncated: false
            };
          }
        }

        const elapsedMs = Number(process.hrtime.bigint() - started) / 1e6;
        const analysis = analyzeStatement(statement);
        const item = { index: i + 1, sql: statement, ...output, elapsedMs: Math.round(elapsedMs) };
        results.push(item);
        auditEntriesForRun.push({
          type: analysis.type,
          sqlSummary: statement.slice(0, 240),
          status: 'success'
        });
      } catch (error) {
        const elapsedMs = Number(process.hrtime.bigint() - started) / 1e6;
        const normalized = normalizeDatabaseError(error);
        const analysis = analyzeStatement(statement);
        const item = {
          index: i + 1,
          sql: statement,
          status: 'error',
          query: false,
          columns: [],
          rows: [],
          affectedRows: null,
          elapsedMs: Math.round(elapsedMs),
          error: normalized
        };
        results.push(item);
        auditEntriesForRun.push({
          type: analysis.type,
          sqlSummary: statement.slice(0, 240),
          status: 'error'
        });
        if (!continueOnError) break;
      }
    }
  } catch (error) {
    const normalized = normalizeDatabaseError(error);
    return res.status(400).json({ ok: false, error: normalized, results });
  } finally {
    if (db) await closeConnection(db).catch(() => {});
  }

  audit(validation.value, auditEntriesForRun);
  res.json({ ok: true, results, stoppedByError: results.some((item) => item.status === 'error') && !continueOnError });
});

app.post('/api/files/preview', upload.single('file'), (req, res) => {
  if (!req.file) return res.status(400).json({ ok: false, errors: ['请选择 .sql 文件'] });

  const originalName = req.file.originalname || 'script.sql';
  if (!/\.sql$/i.test(originalName)) return res.status(400).json({ ok: false, errors: ['仅支持 .sql 文件'] });

  const encoding = String(req.body.encoding || 'utf8').toLowerCase();
  if (!['utf8', 'latin1'].includes(encoding)) {
    return res.status(400).json({ ok: false, errors: ['不支持的文件编码'] });
  }

  const sql = encoding === 'utf8'
    ? iconv.decode(req.file.buffer, 'utf8')
    : iconv.decode(req.file.buffer, 'latin1');
  const database = req.body.database === 'PostgreSQL' ? 'PostgreSQL' : 'MySQL';
  const statements = splitStatements(sql, database);

  res.json({
    ok: true,
    fileName: originalName,
    size: req.file.size,
    encoding,
    statementCount: statements.length,
    preview: statements.slice(0, 10),
    sql
  });
});

app.use((error, req, res, next) => {
  void req;
  void next;
  if (error instanceof multer.MulterError && error.code === 'LIMIT_FILE_SIZE') {
    return res.status(413).json({ ok: false, errors: ['SQL 文件不能超过 10MB'] });
  }
  return res.status(400).json({ ok: false, errors: [error?.message || '请求处理失败'] });
});

app.get('/api/audit', (_req, res) => {
  res.json({ entries: auditEntries });
});

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const distDir = path.resolve(__dirname, '..', 'dist');
if (fs.existsSync(distDir)) {
  app.use(express.static(distDir));
  app.use((_req, res) => res.sendFile(path.join(distDir, 'index.html')));
}

if (process.env.NODE_ENV !== 'test') {
  app.listen(port, '127.0.0.1', () => {
    console.log(`SQL execution platform listening on http://127.0.0.1:${port}`);
  });
}

export { app };
