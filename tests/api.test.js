import { describe, expect, it } from 'vitest';
import request from 'supertest';
import { app } from '../server/index.js';

describe('API', () => {
  it('reports health', async () => {
    const response = await request(app).get('/api/health');
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ ok: true });
  });

  it('rejects invalid connection input', async () => {
    const response = await request(app).post('/api/connect/test').send({});
    expect(response.status).toBe(400);
    expect(response.body.errors.length).toBeGreaterThan(0);
  });

  it('requires confirmation for dangerous SQL', async () => {
    const response = await request(app).post('/api/execute').send({
      connection: {
        type: 'MySQL',
        host: '127.0.0.1',
        port: 3306,
        username: 'tester',
        password: 'not-used',
        database: 'app',
        timeoutSeconds: 10
      },
      sql: 'DROP TABLE users;',
      confirmed: false
    });
    expect(response.status).toBe(409);
    expect(response.body.confirmationRequired).toBe(true);
  });

  it('rejects oversized SQL file uploads', async () => {
    const response = await request(app)
      .post('/api/files/preview')
      .attach('file', Buffer.alloc(10 * 1024 * 1024 + 1), 'large.sql');
    expect(response.status).toBe(413);
  });

  it('previews a UTF-8 SQL file', async () => {
    const response = await request(app)
      .post('/api/files/preview')
      .field('encoding', 'utf8')
      .field('database', 'MySQL')
      .attach('file', Buffer.from("SELECT '测试';"), 'sample.sql');
    expect(response.status).toBe(200);
    expect(response.body.statementCount).toBe(1);
  });

  it('rejects a query shape that cannot be bounded safely before connecting', async () => {
    const response = await request(app).post('/api/execute').send({
      connection: {
        type: 'MySQL',
        host: '127.0.0.1',
        port: 3306,
        username: 'tester',
        password: 'not-used',
        database: 'app',
        timeoutSeconds: 10
      },
      sql: 'SHOW TABLES',
      confirmed: true,
      maxRows: 1000
    });
    expect(response.status).toBe(400);
    expect(response.body.errors[0]).toContain('拒绝执行');
  });
});
