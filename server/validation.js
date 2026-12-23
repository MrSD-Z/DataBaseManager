export function validateConnection(body = {}) {
  const errors = [];
  const host = String(body.host || '').trim();
  const username = String(body.username || '').trim();
  const database = String(body.database || '').trim();
  const password = String(body.password || '');
  const port = Number(body.port);
  const timeoutSeconds = body.timeoutSeconds === '' || body.timeoutSeconds == null
    ? 10
    : Number(body.timeoutSeconds);

  if (!['MySQL', 'PostgreSQL'].includes(body.type)) errors.push('请选择 MySQL 或 PostgreSQL');
  if (!host) errors.push('主机名不能为空');
  if (!username) errors.push('用户名不能为空');
  if (!database) errors.push('数据库名不能为空');
  if (!password) errors.push('密码不能为空');
  if (!Number.isInteger(port) || port < 1 || port > 65535) errors.push('端口必须是 1 到 65535 的整数');
  if (!Number.isFinite(timeoutSeconds) || timeoutSeconds < 1 || timeoutSeconds > 300) {
    errors.push('连接超时必须是 1 到 300 秒');
  }

  if (errors.length) return { errors };
  return {
    value: {
      type: body.type,
      host,
      port,
      username,
      password,
      database,
      timeoutSeconds
    }
  };
}
