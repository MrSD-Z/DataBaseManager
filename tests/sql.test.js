import { describe, expect, it } from 'vitest';
import {
  analyzeStatement,
  buildBoundedQuery,
  normalizeDatabaseError,
  splitStatements,
  summarizeBoundedRows
} from '../server/sql.js';

describe('splitStatements', () => {
  it('does not split semicolons inside quoted strings', () => {
    const sql = "INSERT INTO messages(body) VALUES ('hello; world');\nSELECT 'a;b';";
    const statements = splitStatements(sql, 'MySQL');
    expect(statements).toHaveLength(2);
    expect(statements[0]).toContain("'hello; world'");
  });

  it('handles dollar-quoted PostgreSQL strings and comments', () => {
    const sql = "DO $$ BEGIN RAISE NOTICE 'a;b'; END $$;\n/* comment ; */ SELECT 1;";
    const statements = splitStatements(sql, 'PostgreSQL');
    expect(statements.length).toBeGreaterThanOrEqual(2);
  });
});

describe('dangerous statement detection', () => {
  it('detects write operations and DDL', () => {
    expect(analyzeStatement('DELETE FROM users').dangerous).toBe(true);
    expect(analyzeStatement('DROP TABLE users').dangerous).toBe(true);
    expect(analyzeStatement('SELECT * FROM users').dangerous).toBe(false);
  });

  it('normalizes database errors into Chinese', () => {
    expect(normalizeDatabaseError({ code: 'ECONNREFUSED', message: 'refused' }).message).toContain('无法连接');
    expect(normalizeDatabaseError({ code: '28P01', message: 'bad password' }).message).toContain('拒绝访问');
  });
});

describe('bounded query reads', () => {
  it('rewrites a MySQL SELECT to fetch only maxRows plus one', () => {
    const bounded = buildBoundedQuery('SELECT * FROM users', 'MySQL', 100);
    expect(bounded.bounded).toBe(true);
    expect(bounded.sql).toContain('LIMIT');
    expect(bounded.sql).toMatch(/101/);
  });

  it('preserves a PostgreSQL SELECT that is already below the target', () => {
    const bounded = buildBoundedQuery('SELECT * FROM users LIMIT 50', 'PostgreSQL', 100);
    expect(bounded.bounded).toBe(true);
    expect(bounded.rewritten).toBe(false);
  });

  it('tightens MySQL LIMIT offset,row_count syntax', () => {
    const bounded = buildBoundedQuery(
      'SELECT * FROM users LIMIT 20, 100000000',
      'MySQL',
      100
    );
    expect(bounded.bounded).toBe(true);
    expect(bounded.rewritten).toBe(true);
    expect(bounded.sql).not.toContain('100000000');
    expect(bounded.sql).toMatch(/LIMIT 20,\s*101|LIMIT 20, 101/i);
  });

  it('tightens PostgreSQL LIMIT count OFFSET offset syntax', () => {
    const bounded = buildBoundedQuery(
      'SELECT * FROM users LIMIT 100000000 OFFSET 20',
      'PostgreSQL',
      100
    );
    expect(bounded.bounded).toBe(true);
    expect(bounded.rewritten).toBe(true);
    expect(bounded.sql).not.toContain('100000000');
    expect(bounded.sql).toMatch(/LIMIT 101 OFFSET 20/i);
  });

  it('does not rewrite a DML statement', () => {
    const bounded = buildBoundedQuery('UPDATE users SET active = 1', 'MySQL', 100);
    expect(bounded.bounded).toBe(false);
  });

  it('fetches maxRows plus one and reports a near-limit truncation', () => {
    const bounded = buildBoundedQuery('SELECT * FROM users', 'MySQL', 100);
    expect(bounded.sql).toMatch(/101/);

    const summarized = summarizeBoundedRows(
      Array.from({ length: 101 }, (_, index) => ({ id: index + 1 })),
      100
    );
    expect(summarized.rows).toHaveLength(100);
    expect(summarized.rowCount).toBe(100);
    expect(summarized.truncated).toBe(true);
  });

  it('does not report truncation when the result fits the limit', () => {
    const summarized = summarizeBoundedRows([{ id: 1 }, { id: 2 }], 100);
    expect(summarized.rows).toHaveLength(2);
    expect(summarized.truncated).toBe(false);
  });
});
