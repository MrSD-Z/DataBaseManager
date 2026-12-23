import { describe, expect, it } from 'vitest';
import { validateConnection } from '../server/validation.js';

describe('validateConnection', () => {
  it('accepts a complete MySQL connection', () => {
    const result = validateConnection({
      type: 'MySQL',
      host: '127.0.0.1',
      port: 3306,
      username: 'tester',
      password: 'secret',
      database: 'app',
      timeoutSeconds: 10
    });
    expect(result.errors).toBeUndefined();
    expect(result.value.password).toBe('secret');
  });

  it('rejects invalid ports, required fields, and timeout', () => {
    const result = validateConnection({
      type: 'PostgreSQL',
      host: '',
      port: 70000,
      username: '',
      password: '',
      database: '',
      timeoutSeconds: 0
    });
    expect(result.errors.length).toBeGreaterThanOrEqual(5);
  });
});
