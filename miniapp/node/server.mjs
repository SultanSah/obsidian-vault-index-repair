// @ts-check
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { AppError, createVaultService } from './vault.mjs';
import { decodeHostConnectorValue } from './host-connector-value.mjs';

/** @typedef {import('./miniapp-api.js').MiniAppContext} MiniAppContext */
/** @typedef {import('./miniapp-api.js').MiniAppLifecycle} MiniAppLifecycle */

const ASSETS = new Map([
  ['/dashboard', ['index.html', 'text/html; charset=utf-8']],
  ['/assets/app.js', ['app.js', 'text/javascript; charset=utf-8']],
  ['/assets/styles.css', ['styles.css', 'text/css; charset=utf-8']],
]);
const MAX_BODY = 1024 * 1024;

/** @param {import('node:http').IncomingMessage} request */
async function readJsonBody(request) {
  /** @type {Buffer[]} */
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > MAX_BODY) throw new AppError(413, 'body_too_large', '请求体过大');
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new AppError(400, 'invalid_json', '请求体不是合法 JSON');
  }
}

/** @param {import('node:http').ServerResponse} response @param {number} status @param {unknown} payload */
function sendJson(response, status, payload) {
  const body = JSON.stringify(payload);
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  response.end(body);
}

/** @param {import('node:http').ServerResponse} response @param {unknown} error */
function sendError(response, error) {
  if (error instanceof AppError) {
    sendJson(response, error.status, { error: error.code, message: error.message });
    return;
  }
  const message = error instanceof Error ? error.message : 'unknown_error';
  sendJson(response, 500, { error: 'internal_error', message });
}

const GITHUB_TOOL_REASONS = {
  TOOL_APPROVAL_REQUIRED: '需要在宿主弹窗中批准该工具调用',
  PERMISSION_DENIED: '该工具调用已被权限设置拒绝',
  NOT_PERMITTED: '轻应用未获准调用工具',
  CONNECTOR_UNAVAILABLE: 'GitHub 连接器不可用',
  TOOL_TIMEOUT: '调用超时',
};

/** Read-only check of which GitHub account the Host has connected. @param {MiniAppContext} context */
export async function githubStatus(context) {
  if (!context.capabilities?.has('tool.call')) {
    return { connected: false, reason: '当前宿主版本不支持轻应用调用工具' };
  }
  const { tools, partial } = await context.tool.list();
  const tool = tools.find((item) => item.kind === 'connector' && item.provider === 'github' && item.tool === 'get_me');
  if (!tool) {
    return {
      connected: false,
      reason: partial ? 'GitHub 连接器暂时无法列出，请稍后重试' : '未找到 GitHub 连接器，请先在插件中连接 GitHub',
    };
  }
  if (tool.permission === 'deny') return { connected: false, reason: 'GitHub 工具调用已被权限规则拒绝' };
  const result = await context.tool.call(tool.name, {});
  const value = decodeHostConnectorValue(result.value);
  const profile = Array.isArray(value) ? value[0] : value;
  const login = typeof profile?.login === 'string' ? profile.login : '';
  if (!login) return { connected: false, reason: '调用成功但未解析到账号信息' };
  return {
    connected: true,
    login,
    name: typeof profile.details?.name === 'string' ? profile.details.name : '',
    checkedAt: Date.now(),
  };
}

/** @param {MiniAppContext} context */
export async function start(context) {
  const service = createVaultService({ dataDir: context.dataDir, logger: context.logger });
  await service.init();
  const clientDir = join(context.pluginRoot, 'miniapp/client');

  /** @param {import('node:http').IncomingMessage} request @param {import('node:http').ServerResponse} response */
  async function handle(request, response) {
    const url = new URL(request.url ?? '/', 'http://miniapp.local');
    const path = url.pathname;
    const method = request.method ?? 'GET';
    const query = Object.fromEntries(url.searchParams);

    if (method === 'GET' && ASSETS.has(path)) {
      const [name, type] = /** @type {[string, string]} */ (ASSETS.get(path));
      response.writeHead(200, { 'content-type': type, 'cache-control': 'no-store' });
      response.end(await readFile(join(clientDir, name)));
      return;
    }
    if (method === 'GET' && path === '/api/state') {
      sendJson(response, 200, service.state());
      return;
    }
    if (method === 'GET' && path === '/api/files') {
      sendJson(response, 200, service.listFiles(query));
      return;
    }
    if (method === 'GET' && path === '/api/tables') {
      sendJson(response, 200, service.listTables(query));
      return;
    }
    if (method === 'GET' && path === '/api/issues') {
      sendJson(response, 200, service.listIssues(query));
      return;
    }
    if (method === 'GET' && path === '/api/changes') {
      sendJson(response, 200, service.changes());
      return;
    }
    if (method === 'GET' && path === '/api/changelog') {
      sendJson(response, 200, { items: service.changelog() });
      return;
    }
    if (method === 'POST' && path === '/api/config') {
      sendJson(response, 200, await service.setConfig(await readJsonBody(request)));
      return;
    }
    if (method === 'POST' && path === '/api/scan') {
      sendJson(response, 200, (await service.scan('manual')) ?? { cancelled: true });
      return;
    }
    if (method === 'POST' && path === '/api/changes/ack') {
      sendJson(response, 200, await service.acknowledgeChanges());
      return;
    }
    if (method === 'POST' && path === '/api/issues/apply') {
      const body = /** @type {{ id?: unknown }} */ (await readJsonBody(request));
      if (typeof body.id !== 'string') throw new AppError(400, 'invalid_id', '缺少问题 id');
      sendJson(response, 200, await service.applyIssue(body.id));
      return;
    }
    if (method === 'POST' && path === '/api/issues/ignore') {
      const body = /** @type {{ id?: unknown }} */ (await readJsonBody(request));
      if (typeof body.id !== 'string') throw new AppError(400, 'invalid_id', '缺少问题 id');
      sendJson(response, 200, await service.ignoreIssue(body.id));
      return;
    }
    if (method === 'POST' && path === '/api/records/reset') {
      sendJson(response, 200, await service.resetRecords());
      return;
    }
    if (method === 'GET' && path === '/api/github/status') {
      try {
        sendJson(response, 200, await githubStatus(context));
      } catch (error) {
        const code = /** @type {{ code?: string }} */ (error)?.code;
        const reason = (code && GITHUB_TOOL_REASONS[code]) ?? (error instanceof Error ? error.message : '未知错误');
        sendJson(response, 200, { connected: false, reason });
      }
      return;
    }
    sendJson(response, 404, { error: 'not_found', message: '未找到该接口' });
  }

  const server = createServer((request, response) => {
    handle(request, response).catch((error) => {
      context.logger.warn('miniapp.request.failed', { code: error instanceof AppError ? error.code : 'internal_error' });
      if (!response.headersSent) sendError(response, error);
      else response.end();
    });
  });

  await new Promise((resolve, reject) => {
    const onError = (/** @type {Error} */ error) => reject(error);
    server.once('error', onError);
    server.listen(context.listen.port, context.listen.host, () => {
      server.off('error', onError);
      resolve(undefined);
    });
  });
  context.logger.info('miniapp.runtime.listening');

  let disposal;
  const dispose = async () => {
    if (disposal) return disposal;
    disposal = (async () => {
      context.signal.removeEventListener('abort', onAbort);
      await service.dispose();
      await new Promise((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve(undefined)));
      });
    })();
    return disposal;
  };
  /** @type {() => void} */
  function onAbort() {
    void dispose().catch(() => undefined);
  }
  context.signal.addEventListener('abort', onAbort, { once: true });
  if (context.signal.aborted) await dispose();

  return { dispose };
}
