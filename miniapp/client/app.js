(() => {
  'use strict';

  const VIEW_KEY = 'obsidian-index-view';
  const PAGE_SIZE = 50;
  const TYPE_LABELS = {
    'broken-link': '失效链接',
    'table-pipe': '表格管道',
    'table-columns': '表格列数',
    'table-overflow': '表格超宽',
    encoding: '疑似编码损坏',
  };
  const WATCH_LABELS = {
    on: '实时监测中',
    off: '实时监测已关闭',
    error: '实时监测不可用，请手动扫描',
    unsupported: '当前环境不支持实时监测',
  };

  const $ = (id) => document.getElementById(id);
  const statusEl = $('status');
  const alertEl = $('alert');
  const scanBtn = $('scan-btn');
  const tabs = [...document.querySelectorAll('[role="tab"]')];

  const state = {
    version: -1,
    config: null,
    tab: 'files',
    busy: false,
    formDirty: false,
    resetArmed: false,
    notice: '',
    pages: { files: 0, tables: 0, issues: 0 },
  };

  function el(tag, props, ...children) {
    const node = document.createElement(tag);
    for (const [key, value] of Object.entries(props ?? {})) {
      if (key === 'class') node.className = value;
      else if (key === 'text') node.textContent = value;
      else node.setAttribute(key, value);
    }
    for (const child of children) if (child != null) node.append(child);
    return node;
  }

  const formatTime = (ms) => (ms ? new Date(ms).toLocaleString('zh-Hans', { hour12: false }) : '–');

  function formatBytes(bytes) {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  }

  async function request(url, options) {
    const response = await fetch(url, options);
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(payload.message || `请求失败（${response.status}）`);
    return payload;
  }

  const getJson = (url) => request(url);
  const postJson = (url, body) =>
    request(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

  function showAlert(message) {
    alertEl.textContent = message;
    alertEl.hidden = false;
  }

  function clearAlert() {
    alertEl.hidden = true;
    alertEl.textContent = '';
  }

  function fillForm(config) {
    $('vault-path').value = config.vaultPath ?? '';
    $('include').value = (config.include ?? []).join(', ');
    $('exclude').value = (config.exclude ?? []).join(', ');
    $('write-enabled').checked = config.writeEnabled !== false;
    $('watch-enabled').checked = config.watchEnabled !== false;
  }

  function renderKpis(counts) {
    $('kpi-files').textContent = counts.files;
    $('kpi-tables').textContent = counts.tables;
    $('kpi-links').textContent = counts.links;
    $('kpi-broken').textContent = counts.brokenLinks;
    $('kpi-anomalies').textContent = counts.anomalies;
    $('kpi-pending').textContent = counts.pendingFixes;
  }

  function renderStatus(data) {
    const parts = [];
    if (!data.config.vaultPath) parts.push('请先填写库路径并保存。');
    else if (data.status.scanning) parts.push('正在扫描…');
    else if (!data.status.lastScanAt) parts.push('尚未扫描。');
    else parts.push(`上次扫描 ${formatTime(data.status.lastScanAt)}`);
    parts.push(WATCH_LABELS[data.status.watch] ?? '');
    if (data.status.lastError) parts.push(data.status.lastError);
    if (state.notice) parts.push(state.notice);
    statusEl.textContent = parts.filter(Boolean).join(' · ');
  }

  async function loadState() {
    const data = await getJson('/api/state');
    state.version = data.version;
    state.config = data.config;
    renderKpis(data.counts);
    renderStatus(data);
    if (!state.formDirty) fillForm(data.config);
    return data;
  }

  function renderPager(node, total, page, onPage) {
    node.replaceChildren();
    const from = total ? page * PAGE_SIZE + 1 : 0;
    const to = Math.min(total, (page + 1) * PAGE_SIZE);
    const previous = el('button', { class: 'btn', type: 'button', text: '上一页' });
    const next = el('button', { class: 'btn', type: 'button', text: '下一页' });
    previous.disabled = page === 0;
    next.disabled = (page + 1) * PAGE_SIZE >= total;
    previous.addEventListener('click', () => onPage(page - 1));
    next.addEventListener('click', () => onPage(page + 1));
    node.append(el('span', { class: 'muted', text: total ? `第 ${from}–${to} 条，共 ${total} 条` : '共 0 条' }), previous, next);
  }

  function emptyRow(body, columns, text) {
    body.replaceChildren(el('tr', null, el('td', { colspan: String(columns), class: 'empty', text })));
  }

  async function renderFiles() {
    const page = state.pages.files;
    const query = new URLSearchParams({
      q: $('files-q').value,
      sort: $('files-sort').value,
      offset: String(page * PAGE_SIZE),
      limit: String(PAGE_SIZE),
    });
    const data = await getJson(`/api/files?${query}`);
    const body = $('files-body');
    if (!data.items.length) {
      emptyRow(body, 7, '没有匹配的文件。');
    } else {
      body.replaceChildren(
        ...data.items.map((item) =>
          el(
            'tr',
            null,
            el('td', null, el('span', { class: 'path', text: item.path }), item.hidden ? el('span', { class: 'tag', text: '点目录' }) : null),
            el('td', { text: item.title }),
            el('td', { class: 'num', text: formatBytes(item.size) }),
            el('td', { class: 'num', text: String(item.links) }),
            el('td', { class: 'num', text: String(item.tables) }),
            el('td', { class: 'num', text: String(item.issues) }),
            el('td', { class: 'muted', text: formatTime(item.mtimeMs) }),
          ),
        ),
      );
    }
    renderPager($('files-pager'), data.total, page, (next) => {
      state.pages.files = Math.max(0, next);
      void renderFiles();
    });
  }

  async function renderTables() {
    const page = state.pages.tables;
    const query = new URLSearchParams({
      q: $('tables-q').value,
      onlyIssues: $('tables-only').checked ? '1' : '',
      offset: String(page * PAGE_SIZE),
      limit: String(PAGE_SIZE),
    });
    const data = await getJson(`/api/tables?${query}`);
    const body = $('tables-body');
    if (!data.items.length) {
      emptyRow(body, 6, '没有匹配的表格。');
    } else {
      body.replaceChildren(
        ...data.items.map((item) =>
          el(
            'tr',
            null,
            el('td', null, el('span', { class: 'path', text: item.path })),
            el('td', { class: 'num', text: String(item.line) }),
            el('td', { class: 'num', text: String(item.cols) }),
            el('td', { class: 'num', text: String(item.rows) }),
            el('td', { text: item.headers.join(' | ') }),
            el('td', { class: 'num', text: String(item.issues) }),
          ),
        ),
      );
    }
    renderPager($('tables-pager'), data.total, page, (next) => {
      state.pages.tables = Math.max(0, next);
      void renderTables();
    });
  }

  async function renderChanges() {
    const data = await getJson('/api/changes');
    const groups = [
      ['新增', data.added],
      ['修改', data.modified],
      ['删除', data.deleted],
    ];
    const total = data.added.length + data.modified.length + data.deleted.length;
    $('ack-btn').disabled = total === 0;
    $('changes-hint').textContent = total
      ? `共 ${total} 处未确认的变更，确认后基线更新为当前状态。`
      : '与上次确认的基线一致，没有未确认的变更。';
    const body = $('changes-body');
    if (!total) {
      body.replaceChildren(el('p', { class: 'empty', text: '暂无未确认的变更。' }));
      return;
    }
    body.replaceChildren(
      ...groups
        .filter(([, items]) => items.length)
        .map(([label, items]) =>
          el(
            'section',
            { class: 'change-group' },
            el('h3', { text: `${label}（${items.length}）` }),
            el(
              'ul',
              { class: 'change-list' },
              ...items.map((item) =>
                el('li', null, el('span', { class: 'path', text: item.path }), el('span', { class: 'muted', text: ` · ${formatBytes(item.size)} · ${formatTime(item.mtimeMs)}` })),
              ),
            ),
          ),
        ),
    );
  }

  function issueCard(issue) {
    const head = el(
      'div',
      { class: 'issue-head' },
      el('span', { class: `tag ${issue.fixable ? 'fixable' : 'report'}`, text: TYPE_LABELS[issue.type] ?? issue.type }),
      el('span', { class: 'path', text: `${issue.file}:${issue.line}` }),
      issue.ignored ? el('span', { class: 'tag', text: '已忽略' }) : null,
    );
    const children = [head, el('p', { class: 'issue-msg', text: issue.message })];
    if (issue.fixable) {
      children.push(
        el(
          'div',
          { class: 'diff', 'aria-label': '修复前后差异' },
          el('div', { class: 'diff-line del' }, el('span', { class: 'sign', text: '-' }), el('span', { text: issue.before })),
          el('div', { class: 'diff-line add' }, el('span', { class: 'sign', text: '+' }), el('span', { text: issue.after })),
        ),
        el('p', { class: 'issue-note', text: `修复：${issue.fixNote ?? ''}` }),
      );
      if (!issue.ignored) {
        const apply = el('button', { class: 'btn primary', type: 'button', 'data-action': 'apply', 'data-id': issue.id, text: '批准并写回' });
        if (!state.config?.writeEnabled) {
          apply.disabled = true;
          apply.title = '写回已关闭，请在设置中开启';
        }
        children.push(
          el(
            'div',
            { class: 'issue-actions' },
            apply,
            el('button', { class: 'btn', type: 'button', 'data-action': 'ignore', 'data-id': issue.id, text: '忽略' }),
          ),
        );
      }
    } else {
      children.push(el('p', { class: 'issue-note', text: '仅报告：不在允许修复范围内。' }));
      if (!issue.ignored) {
        children.push(
          el('div', { class: 'issue-actions' }, el('button', { class: 'btn', type: 'button', 'data-action': 'ignore', 'data-id': issue.id, text: '忽略' })),
        );
      }
    }
    return el('article', { class: 'issue' }, ...children);
  }

  async function renderIssues() {
    const page = state.pages.issues;
    const query = new URLSearchParams({
      q: $('issues-q').value,
      type: $('issues-type').value,
      status: $('issues-status').value,
      offset: String(page * PAGE_SIZE),
      limit: String(PAGE_SIZE),
    });
    const data = await getJson(`/api/issues?${query}`);
    const body = $('issues-body');
    body.replaceChildren(...(data.items.length ? data.items.map(issueCard) : [el('p', { class: 'empty', text: '没有匹配的问题。' })]));
    renderPager($('issues-pager'), data.total, page, (next) => {
      state.pages.issues = Math.max(0, next);
      void renderIssues();
    });
  }

  async function renderLog() {
    const data = await getJson('/api/changelog');
    const body = $('log-body');
    if (!data.items.length) {
      emptyRow(body, 5, '还没有写回记录。');
      return;
    }
    body.replaceChildren(
      ...data.items.map((item) =>
        el(
          'tr',
          null,
          el('td', { class: 'muted', text: formatTime(item.appliedAt) }),
          el('td', null, el('span', { class: 'path', text: `${item.file}:${item.line}` })),
          el('td', { text: TYPE_LABELS[item.type] ?? item.type }),
          el('td', { text: item.fixNote || item.message }),
          el('td', null, el('span', { class: 'path', text: item.backup })),
        ),
      ),
    );
  }

  async function refreshTab() {
    const render = { files: renderFiles, tables: renderTables, changes: renderChanges, issues: renderIssues, log: renderLog }[state.tab];
    try {
      await render();
    } catch (error) {
      showAlert(error instanceof Error ? error.message : '加载失败');
    }
  }

  async function checkGithub() {
    const button = $('github-check-btn');
    const output = $('github-status');
    button.disabled = true;
    output.textContent = '正在校验…';
    try {
      const data = await getJson('/api/github/status');
      output.textContent = data.connected
        ? `已连接：${data.login}${data.name ? `（${data.name}）` : ''} · 校验于 ${formatTime(data.checkedAt)}`
        : `未连接：${data.reason}`;
    } catch (error) {
      output.textContent = `校验失败：${error instanceof Error ? error.message : '未知错误'}`;
    } finally {
      button.disabled = false;
    }
  }

  async function runScan() {
    if (state.busy) return;
    state.busy = true;
    state.notice = '';
    scanBtn.disabled = true;
    statusEl.textContent = '正在扫描…';
    try {
      await postJson('/api/scan', {});
      clearAlert();
    } catch (error) {
      showAlert(error instanceof Error ? error.message : '扫描失败');
    } finally {
      state.busy = false;
      scanBtn.disabled = false;
      await loadState();
      await refreshTab();
    }
  }

  function selectTab(tab) {
    state.tab = tab;
    for (const button of tabs) {
      const active = button.dataset.tab === tab;
      button.setAttribute('aria-selected', String(active));
      $(`panel-${button.dataset.tab}`).hidden = !active;
    }
    saveView();
    void refreshTab();
  }

  function saveView() {
    const view = {
      tab: state.tab,
      pages: state.pages,
      files: { q: $('files-q').value, sort: $('files-sort').value },
      tables: { q: $('tables-q').value, only: $('tables-only').checked },
      issues: { q: $('issues-q').value, type: $('issues-type').value, status: $('issues-status').value },
    };
    try {
      localStorage.setItem(VIEW_KEY, JSON.stringify(view));
    } catch {
      /* storage unavailable: view state is optional */
    }
  }

  function restoreView() {
    try {
      const view = JSON.parse(localStorage.getItem(VIEW_KEY) ?? 'null');
      if (!view) return;
      $('files-q').value = view.files?.q ?? '';
      $('files-sort').value = view.files?.sort ?? 'path';
      $('tables-q').value = view.tables?.q ?? '';
      $('tables-only').checked = Boolean(view.tables?.only);
      $('issues-q').value = view.issues?.q ?? '';
      $('issues-type').value = view.issues?.type ?? 'all';
      $('issues-status').value = view.issues?.status ?? 'open';
      state.pages = { files: view.pages?.files ?? 0, tables: view.pages?.tables ?? 0, issues: view.pages?.issues ?? 0 };
      state.tab = view.tab ?? 'files';
    } catch {
      /* ignore a broken view state */
    }
  }

  function debounce(fn) {
    let timer = null;
    return () => {
      clearTimeout(timer);
      timer = setTimeout(fn, 300);
    };
  }

  function applyTheme(theme) {
    document.documentElement.dataset.theme = theme === 'dark' ? 'dark' : 'light';
  }

  function setupTheme() {
    const media = window.matchMedia('(prefers-color-scheme: dark)');
    applyTheme(media.matches ? 'dark' : 'light');
    media.addEventListener('change', (event) => applyTheme(event.matches ? 'dark' : 'light'));
    const hostUi = window.miniapp?.host?.ui;
    if (!hostUi?.subscribe) return;
    const subscription = hostUi.subscribe(({ theme }) => applyTheme(theme), {
      onError: () => undefined,
    });
    window.addEventListener('pagehide', () => subscription?.dispose?.(), { once: true });
  }

  function wire() {
    for (const button of tabs) {
      button.addEventListener('click', () => selectTab(button.dataset.tab));
      button.addEventListener('keydown', (event) => {
        if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft') return;
        event.preventDefault();
        const index = tabs.indexOf(button);
        const target = tabs[(index + (event.key === 'ArrowRight' ? 1 : tabs.length - 1)) % tabs.length];
        target.focus();
        selectTab(target.dataset.tab);
      });
    }

    scanBtn.addEventListener('click', () => void runScan());

    $('github-check-btn').addEventListener('click', () => void checkGithub());

    $('config-form').addEventListener('input', () => {
      state.formDirty = true;
    });
    $('config-form').addEventListener('submit', async (event) => {
      event.preventDefault();
      try {
        await postJson('/api/config', {
          vaultPath: $('vault-path').value,
          include: $('include').value,
          exclude: $('exclude').value,
          writeEnabled: $('write-enabled').checked,
          watchEnabled: $('watch-enabled').checked,
        });
        state.formDirty = false;
        clearAlert();
        const data = await loadState();
        if (data.status.catchUpPending) await runScan();
        else await refreshTab();
      } catch (error) {
        showAlert(error instanceof Error ? error.message : '保存失败');
      }
    });

    $('files-q').addEventListener(
      'input',
      debounce(() => {
        state.pages.files = 0;
        saveView();
        void renderFiles();
      }),
    );
    $('files-sort').addEventListener('change', () => {
      state.pages.files = 0;
      saveView();
      void renderFiles();
    });
    $('tables-q').addEventListener(
      'input',
      debounce(() => {
        state.pages.tables = 0;
        saveView();
        void renderTables();
      }),
    );
    $('tables-only').addEventListener('change', () => {
      state.pages.tables = 0;
      saveView();
      void renderTables();
    });
    for (const id of ['issues-q', 'issues-type', 'issues-status']) {
      $(id).addEventListener(
        id === 'issues-q' ? 'input' : 'change',
        debounce(() => {
          state.pages.issues = 0;
          saveView();
          void renderIssues();
        }),
      );
    }

    $('issues-body').addEventListener('click', async (event) => {
      const button = event.target.closest('button[data-action]');
      if (!button) return;
      const { action, id } = button.dataset;
      button.disabled = true;
      try {
        if (action === 'apply') {
          const entry = await postJson('/api/issues/apply', { id });
          state.notice = `已写回 ${entry.file}:${entry.line}`;
        } else {
          await postJson('/api/issues/ignore', { id });
          state.notice = '已忽略该问题';
        }
        clearAlert();
      } catch (error) {
        showAlert(error instanceof Error ? error.message : '操作失败');
      } finally {
        await loadState();
        await refreshTab();
      }
    });

    $('ack-btn').addEventListener('click', async () => {
      try {
        await postJson('/api/changes/ack', {});
        state.notice = '基线已更新为当前状态';
        clearAlert();
      } catch (error) {
        showAlert(error instanceof Error ? error.message : '操作失败');
      } finally {
        await loadState();
        await refreshTab();
      }
    });

    const resetBtn = $('reset-btn');
    resetBtn.addEventListener('click', async () => {
      if (!state.resetArmed) {
        state.resetArmed = true;
        resetBtn.textContent = '再点一次确认清空';
        setTimeout(() => {
          state.resetArmed = false;
          resetBtn.textContent = '清空记录';
        }, 4000);
        return;
      }
      state.resetArmed = false;
      resetBtn.textContent = '清空记录';
      try {
        await postJson('/api/records/reset', {});
        state.notice = '变更记录、忽略项与基线已清空';
        clearAlert();
      } catch (error) {
        showAlert(error instanceof Error ? error.message : '操作失败');
      } finally {
        await loadState();
        await refreshTab();
      }
    });

    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') {
        saveView();
        return;
      }
      void loadState().then(refreshTab);
    });
  }

  async function poll() {
    if (document.hidden || state.busy) return;
    try {
      const data = await getJson('/api/state');
      renderStatus(data);
      renderKpis(data.counts);
      if (data.version !== state.version) {
        state.version = data.version;
        state.config = data.config;
        if (!state.formDirty) fillForm(data.config);
        await refreshTab();
      }
    } catch {
      /* keep the last known view when the runtime is restarting */
    }
  }

  async function start() {
    setupTheme();
    restoreView();
    wire();
    selectTab(state.tab);
    try {
      const data = await loadState();
      if (data.status.catchUpPending) await runScan();
      else await refreshTab();
    } catch (error) {
      showAlert(error instanceof Error ? error.message : '无法连接本地服务');
    }
    setInterval(() => void poll(), 4000);
  }

  void start();
})();
