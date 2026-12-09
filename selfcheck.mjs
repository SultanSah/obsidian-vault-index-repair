// Self-check for the vault domain service. Run: node selfcheck.mjs
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createVaultService } from './miniapp/node/vault.mjs';

const root = await mkdtemp(join(tmpdir(), 'obsidian-index-'));
const vault = join(root, 'vault');
const dataDir = join(root, 'data');
const write = async (rel, content) => {
  const absolute = join(vault, ...rel.split('/'));
  await mkdir(join(absolute, '..'), { recursive: true });
  await writeFile(absolute, content);
};

try {
  await write('notes/alpha.md', '# Alpha\n\n参见 [[notes/beta|Beta]]。\n\n| 列 | 值 |\n|---|---|\n| a | b |\n');
  await write('notes/beta.md', '# Beta\n\n正文。\n');
  await write('.workbuddy/memory/log.md', '# Log\n');
  await write(
    'notes/broken.md',
    [
      '# Broken',
      '',
      '缺失目标 [[missing-note]]，点目录目标 [[.workbuddy/memory/log.md]]。',
      '',
      '| 子目录 | 入口 |',
      '|---|---|',
      '| A | [[notes/beta|Beta]] |',
      '| B | Example_Project_V6_Submission_Package_X |',
      '',
      '损坏行：??????',
      '',
    ].join('\n'),
  );
  await write('skip/ignored.md', '# Ignored\n');
  await write(
    'notes/urls.md',
    ['# URLs', '', '| 名称 | 链接 |', '|---|---|', '| 文档 | https://example.com/p-0000000000.html |', ''].join('\n'),
  );
  await write('notes/bom.md', '\ufeff# BOM\n\n点目录 [[.workbuddy/memory/log.md]]\n');
  await mkdir(join(vault, 'notes'), { recursive: true });
  await writeFile(join(vault, 'notes', 'gbk.md'), Buffer.concat([Buffer.from('# GBK\n\n点目录 [[.workbuddy/memory/log.md]]\n', 'utf8'), Buffer.from([0xc4, 0xe3])]));

  const service = createVaultService({
    dataDir,
    logger: { info: () => {}, warn: () => {} },
  });
  await service.init();
  await service.setConfig({ vaultPath: vault, include: '', exclude: 'skip' });
  const summary = await service.scan('selfcheck');
  assert.equal(summary.files, 7, '扫描范围内应含 7 个 md（含点目录与排除项之外的文件）');

  const files = service.listFiles({ limit: 50 });
  assert.ok(!files.items.some((item) => item.path.startsWith('skip/')), 'exclude 应排除 skip/');
  assert.ok(files.items.some((item) => item.path === '.workbuddy/memory/log.md'), '点目录文件应保留在索引中');

  const open = service.listIssues({ status: 'open', limit: 200 }).items;
  const types = (type) => open.filter((issue) => issue.type === type);
  assert.equal(types('broken-link').length, 4, '4 条失效链接：missing + 3 个点目录目标');
  assert.ok(!open.some((issue) => issue.target === 'notes/beta'), '可解析链接不应报问题');
  assert.equal(types('table-pipe').length, 1, '表格内未转义管道');
  assert.equal(types('table-overflow').length, 1, '超长不可断行标识符（URL 不应计入）');
  assert.equal(types('encoding').length, 1, '疑似编码损坏');
  assert.equal(types('table-columns').length, 1, '未转义管道会把该行切成 3 列');

  const pipe = types('table-pipe')[0];
  assert.ok(pipe.after.includes('[[notes/beta\\|Beta]]'), '修复应转义管道');
  const applied = await service.applyIssue(pipe.id);
  assert.equal(applied.type, 'table-pipe');
  assert.ok((await readFile(join(vault, 'notes', 'broken.md'), 'utf8')).includes('[[notes/beta\\|Beta]]'), '写回应落到文件');
  assert.equal(service.changelog().length, 1, '变更记录应新增一条');
  assert.ok(!service.listIssues({ status: 'open', limit: 200 }).items.some((issue) => issue.id === pipe.id), '已修复问题应消失');
  assert.equal(service.listIssues({ status: 'open', limit: 200 }).items.filter((issue) => issue.type === 'table-columns').length, 0, '转义后列数应恢复一致');
  assert.equal(
    service.listIssues({ status: 'open', limit: 200 }).items.filter((issue) => issue.type === 'broken-link').length,
    4,
    '转义后的别名不应产生新的失效链接',
  );

  const dotDir = service.listIssues({ status: 'open', limit: 200 }).items.find((issue) => issue.reason === 'dotdir' && issue.file === 'notes/broken.md');
  assert.ok(dotDir?.fixable, '点目录链接应可修复');
  await service.applyIssue(dotDir.id);
  assert.ok((await readFile(join(vault, 'notes', 'broken.md'), 'utf8')).includes('点目录目标 .workbuddy/memory/log.md。'), '应改为路径文本');

  const bom = service.listIssues({ status: 'open', limit: 200 }).items.find((issue) => issue.file === 'notes/bom.md');
  await service.applyIssue(bom.id);
  const bomBytes = await readFile(join(vault, 'notes', 'bom.md'));
  assert.ok(bomBytes.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf])), 'BOM 应保留');

  const gbk = service.listIssues({ status: 'open', limit: 200 }).items.find((issue) => issue.file === 'notes/gbk.md');
  await assert.rejects(() => service.applyIssue(gbk.id), (error) => error.code === 'encoding_unsupported', '非 UTF-8 文件应拒绝写入');

  const overflow = service.listIssues({ status: 'open', limit: 200 }).items.find((issue) => issue.type === 'table-overflow');
  await writeFile(join(vault, 'notes', 'broken.md'), (await readFile(join(vault, 'notes', 'broken.md'), 'utf8')).replace('Example_Project_V6_Submission_Package_X', 'Changed_By_Someone_Else_Entirely'));
  await assert.rejects(() => service.applyIssue(overflow.id), (error) => error.code === 'stale', '文件已变化应报 stale');

  await service.setConfig({ writeEnabled: false });
  const afterDisable = service.listIssues({ status: 'open', limit: 200 }).items.find((issue) => issue.fixable);
  await assert.rejects(() => service.applyIssue(afterDisable.id), (error) => error.code === 'write_disabled', '关闭写回应拒绝');
  await service.setConfig({ writeEnabled: true });

  await service.ignoreIssue(afterDisable.id);
  assert.ok(!service.listIssues({ status: 'open', limit: 200 }).items.some((issue) => issue.id === afterDisable.id), '忽略后不应出现在待处理列表');
  assert.ok(service.listIssues({ status: 'ignored', limit: 200 }).items.some((issue) => issue.id === afterDisable.id), '忽略项应可查看');

  await write('notes/new-note.md', '# New\n');
  await service.scan('selfcheck-2');
  const changes = service.changes();
  assert.deepEqual(changes.added.map((item) => item.path), ['notes/new-note.md'], '应报新增');
  assert.ok(changes.modified.some((item) => item.path === 'notes/broken.md'), '应报修改');
  await service.acknowledgeChanges();
  assert.equal(service.changes().added.length + service.changes().modified.length + service.changes().deleted.length, 0, '确认后变更应清空');

  await service.resetRecords();
  assert.equal(service.changelog().length, 0, '清空记录后变更记录为空');

  await service.dispose();
  console.log('SELFCHECK_OK');
} finally {
  await rm(root, { recursive: true, force: true });
}
