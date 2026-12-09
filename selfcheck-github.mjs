// Self-check for the read-only GitHub connection probe. Run: node selfcheck-github.mjs
import assert from 'node:assert/strict';
import { githubStatus } from './miniapp/node/server.mjs';

const context = (tools, call) => ({
  capabilities: { has: (name) => name === 'tool.call' },
  tool: { list: async () => ({ tools, partial: false }), call },
});
const githubTool = {
  kind: 'connector',
  provider: 'github',
  tool: 'get_me',
  name: 'connector__github__get_me',
  permission: 'allow',
};
const never = async () => {
  throw new Error('不应调用');
};

const envelope = [
  {
    type: 'text',
    text: JSON.stringify({ login: 'example-user', profile_url: 'https://github.com/example-user', details: { name: 'Example User' } }),
  },
];

const fromEnvelope = await githubStatus(context([githubTool], async () => ({ kind: 'connector', value: envelope })));
assert.equal(fromEnvelope.connected, true, '单文本块信封应解析出账号');
assert.equal(fromEnvelope.login, 'example-user');
assert.equal(fromEnvelope.name, 'Example User');

const fromObject = await githubStatus(context([githubTool], async () => ({ kind: 'connector', value: { login: 'direct' } })));
assert.equal(fromObject.login, 'direct', '直接对象应原样使用');

const missing = await githubStatus(context([], never));
assert.equal(missing.connected, false, '找不到 GitHub 工具时不应调用');

const denied = await githubStatus(context([{ ...githubTool, permission: 'deny' }], never));
assert.equal(denied.connected, false, '权限为 deny 时不应调用');

const oldHost = await githubStatus({ capabilities: { has: () => false }, tool: {} });
assert.equal(oldHost.connected, false, '宿主不支持工具调用时应返回未连接');

console.log('GITHUB_SELFCHECK_OK');
