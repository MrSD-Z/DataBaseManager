import { useEffect, useMemo, useState } from 'react';

const EMPTY_CONNECTION = {
  type: 'MySQL',
  host: '',
  port: 3306,
  username: '',
  password: '',
  database: '',
  timeoutSeconds: 10
};

async function api(path, options = {}) {
  const response = await fetch(path, options);
  let data;
  try {
    data = await response.json();
  } catch {
    data = { ok: false, errors: ['服务器返回了无效响应'] };
  }
  if (!response.ok && data.ok !== false) data.ok = false;
  return data;
}

function App() {
  const [connection, setConnection] = useState(() => {
    const saved = JSON.parse(localStorage.getItem('sql-platform.connection') || '{}');
    return { ...EMPTY_CONNECTION, ...saved, password: '', port: saved.port || (saved.type === 'PostgreSQL' ? 5432 : 3306) };
  });
  const [showPassword, setShowPassword] = useState(false);
  const [connectionStatus, setConnectionStatus] = useState(null);
  const [tab, setTab] = useState('manual');
  const [sql, setSql] = useState('');
  const [continueOnError, setContinueOnError] = useState(false);
  const [maxRows, setMaxRows] = useState(1000);
  const [encoding, setEncoding] = useState('utf8');
  const [fileInfo, setFileInfo] = useState(null);
  const [results, setResults] = useState([]);
  const [audit, setAudit] = useState([]);
  const [running, setRunning] = useState(false);
  const [message, setMessage] = useState('');

  useEffect(() => {
    const safeConnection = { ...connection };
    delete safeConnection.password;
    localStorage.setItem('sql-platform.connection', JSON.stringify(safeConnection));
  }, [connection]);

  useEffect(() => {
    api('/api/audit').then((data) => setAudit(data.entries || []));
  }, []);

  const targetLabel = useMemo(() => {
    if (!connectionStatus?.ok) return '未连接';
    return `${connectionStatus.target}`;
  }, [connectionStatus]);

  function updateConnection(key, value) {
    setConnection((current) => ({
      ...current,
      [key]: value,
      ...(key === 'type' ? { port: value === 'PostgreSQL' ? 5432 : 3306 } : {})
    }));
  }

  async function testConnection() {
    setConnectionStatus(null);
    setMessage('');
    const data = await api('/api/connect/test', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(connection)
    });
    if (data.ok) {
      setConnectionStatus(data);
      setMessage(data.message);
    } else {
      setConnectionStatus({ ok: false });
      setMessage((data.errors || []).join('；') || data.error?.message || '连接失败');
    }
  }

  async function previewFile(event) {
    const file = event.target.files?.[0];
    if (!file) return;
    setMessage('');
    const form = new FormData();
    form.append('file', file);
    form.append('encoding', encoding);
    form.append('database', connection.type);
    const data = await api('/api/files/preview', { method: 'POST', body: form });
    if (data.ok) {
      setFileInfo(data);
      setSql(data.sql);
      setMessage(`已解析 ${data.statementCount} 条语句`);
    } else {
      setFileInfo(null);
      setSql('');
      setMessage((data.errors || []).join('；') || '文件解析失败');
    }
  }

  async function execute(confirmed = false) {
    if (!sql.trim()) {
      setMessage('请输入或上传 SQL');
      return;
    }
    setRunning(true);
    setMessage('');
    setResults([]);
    const data = await api('/api/execute', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        connection,
        sql,
        continueOnError,
        maxRows,
        confirmed
      })
    });
    setRunning(false);

    if (data.confirmationRequired) {
      const types = data.dangerousStatements.map((item) => item.type).join('、');
      if (window.confirm(`检测到高危写操作：${types}。确认继续执行吗？`)) {
        await execute(true);
      } else {
        setMessage('已取消执行');
      }
      return;
    }

    if (!data.ok) {
      setMessage((data.errors || []).join('；') || data.error?.message || '执行失败');
      if (data.results) setResults(data.results);
      return;
    }

    setResults(data.results || []);
    setConnectionStatus((current) => current?.ok ? current : { ok: true, target: `${connection.type}://${connection.host}:${connection.port}/${connection.database}` });
    setMessage(data.stoppedByError ? '执行遇到错误并已中断' : '执行完成');
    const auditData = await api('/api/audit');
    setAudit(auditData.entries || []);
  }

  return (
    <div className="app-shell">
      <header>
        <div>
          <p className="eyebrow">DATABASE TOOL</p>
          <h1>SQL 脚本自动化执行平台</h1>
        </div>
        <div className={`status ${connectionStatus?.ok ? 'connected' : ''}`}>
          <span />
          {targetLabel}
        </div>
      </header>

      <main>
        <aside>
          <h2>数据库连接</h2>
          <label>数据库类型
            <select value={connection.type} onChange={(event) => updateConnection('type', event.target.value)}>
              <option>MySQL</option>
              <option>PostgreSQL</option>
            </select>
          </label>
          <label>主机
            <input value={connection.host} onChange={(event) => updateConnection('host', event.target.value)} placeholder="127.0.0.1" />
          </label>
          <div className="form-grid">
            <label>端口
              <input type="number" min="1" max="65535" value={connection.port} onChange={(event) => updateConnection('port', event.target.value)} />
            </label>
            <label>超时秒数
              <input type="number" min="1" max="300" value={connection.timeoutSeconds} onChange={(event) => updateConnection('timeoutSeconds', event.target.value)} />
            </label>
          </div>
          <label>用户名
            <input value={connection.username} onChange={(event) => updateConnection('username', event.target.value)} />
          </label>
          <label>密码
            <div className="password-field">
              <input type={showPassword ? 'text' : 'password'} value={connection.password} onChange={(event) => updateConnection('password', event.target.value)} autoComplete="new-password" />
              <button type="button" className="icon-button" onClick={() => setShowPassword((value) => !value)}>
                {showPassword ? '隐藏' : '显示'}
              </button>
            </div>
          </label>
          <label>数据库名
            <input value={connection.database} onChange={(event) => updateConnection('database', event.target.value)} />
          </label>
          <button type="button" className="secondary" onClick={testConnection}>测试连接</button>
        </aside>

        <section className="workspace">
          <div className="tabs">
            <button className={tab === 'manual' ? 'active' : ''} onClick={() => setTab('manual')}>手写 SQL</button>
            <button className={tab === 'file' ? 'active' : ''} onClick={() => setTab('file')}>上传文件</button>
          </div>

          {tab === 'manual' ? (
            <textarea
              className="sql-editor"
              value={sql}
              onChange={(event) => setSql(event.target.value)}
              placeholder="SELECT * FROM users;&#10;&#10;UPDATE users SET active = 1 WHERE id = 1;"
              spellCheck="false"
            />
          ) : (
            <div className="file-panel">
              <div className="file-controls">
                <input type="file" accept=".sql,text/plain" onChange={previewFile} />
                <label>编码
                  <select value={encoding} onChange={(event) => setEncoding(event.target.value)}>
                    <option value="utf8">UTF-8</option>
                    <option value="latin1">Latin-1</option>
                  </select>
                </label>
              </div>
              {fileInfo && (
                <div className="file-info">
                  <strong>{fileInfo.fileName}</strong>
                  <span>{(fileInfo.size / 1024).toFixed(1)} KB</span>
                  <span>{fileInfo.statementCount} 条语句</span>
                  <pre>{fileInfo.preview.join('\n\n')}</pre>
                </div>
              )}
            </div>
          )}

          <div className="execution-controls">
            <label className="checkbox">
              <input type="checkbox" checked={continueOnError} onChange={(event) => setContinueOnError(event.target.checked)} />
              遇错继续执行
            </label>
            <label>结果行数上限
              <input type="number" min="1" max="10000" value={maxRows} onChange={(event) => setMaxRows(Number(event.target.value))} />
            </label>
            <button type="button" className="primary" disabled={running} onClick={() => execute(false)}>
              {running ? '执行中...' : '执行 SQL'}
            </button>
          </div>
          {message && <div className="message">{message}</div>}
        </section>
      </main>

      <section className="results">
        <div className="section-heading">
          <h2>执行结果</h2>
          <span>{results.length} 条语句</span>
        </div>
        {results.map((item) => (
          <article className="statement-result" key={item.index}>
            <div className="statement-head">
              <div>
                <span className={`badge ${item.status}`}>{item.status === 'success' ? '成功' : '失败'}</span>
                <strong>语句 {item.index}</strong>
              </div>
              <span>{item.elapsedMs} ms</span>
            </div>
            <code>{item.sql}</code>
            {item.status === 'error' ? (
              <div className="db-error">
                <strong>{item.error.code}</strong>
                <span>{item.error.message}</span>
              </div>
            ) : item.query ? (
              item.rows.length ? (
                <>
                  {item.truncated && <p className="limit-note">结果已截断：仅展示前 {item.rows.length} 行</p>}
                  <div className="table-wrap">
                    <table>
                      <thead><tr>{item.columns.map((column) => <th key={column}>{column}</th>)}</tr></thead>
                      <tbody>
                        {item.rows.map((row, rowIndex) => (
                          <tr key={rowIndex}>
                            {item.columns.map((column) => <td key={column}>{String(row[column] ?? '')}</td>)}
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </>
              ) : <p className="empty">查询成功，无结果行</p>
            ) : (
              <p className="affected">影响行数：{item.affectedRows ?? '未知'}</p>
            )}
          </article>
        ))}
      </section>

      <section className="audit">
        <div className="section-heading">
          <h2>执行审计</h2>
          <span>内存保留，最多 500 条</span>
        </div>
        {audit.length ? audit.map((entry) => (
          <div className="audit-row" key={entry.id}>
            <span className={`badge ${entry.status}`}>{entry.status === 'success' ? '成功' : '失败'}</span>
            <time>{new Date(entry.time).toLocaleString('zh-CN')}</time>
            <strong>{entry.database}</strong>
            <span>{entry.type}</span>
            <code>{entry.sqlSummary}</code>
          </div>
        )) : <p className="empty">暂无执行记录</p>}
      </section>
    </div>
  );
}

export default App;
