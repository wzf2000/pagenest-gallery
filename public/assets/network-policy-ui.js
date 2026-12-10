// Administrator-only network configuration. Remote settings become DOM text, never HTML.
const ACTIONS = [['deny', '拒绝访问'], ['allow', '允许访问']];
const EVENTS = [['login', '密码登录'], ['register', '账号注册'], ['upload', '上传文件']];
const SCOPES = [['ip', '同一 IP'], ['account', '同一账号']];
const WINDOWS = [['minute', '每分钟'], ['hour', '每小时'], ['day', '每天']];

function localTime(value) {
  if (typeof value !== 'string' || !value) return '';
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return '';
  const pad = number => String(number).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function utcTime(value) {
  if (!value) return null;
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(value)) throw new Error('请填写有效的规则到期时间。');
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) throw new Error('请填写有效的规则到期时间。');
  return date.toISOString().replace('.000Z', 'Z');
}

export async function renderNetworkPolicyAdmin(ctx, root) {
  if (ctx.state.user?.role !== 'admin' || !ctx.state.features.management) {
    root.replaceChildren(ctx.el('p', 'error-box', '该页面需要管理员权限。')); return;
  }
  const actor = ctx.state.user.id;
  const ipEnabled = ctx.state.features.ip_bans !== false;
  const limitsEnabled = ctx.state.features.upload_limits !== false;
  const controller = ctx.state.routeController;
  const active = () => host.isConnected && ctx.state.user?.id === actor && ctx.state.user?.role === 'admin'
    && ctx.state.features.management && (!controller || ctx.state.routeController === controller) && !controller?.signal.aborted;
  const request = (options = {}) => ctx.api('/api/manage/network', { signal: controller?.signal, ...options });
  const host = ctx.el('div', 'pg-settings-card pg-settings-card-wide'); host.dataset.networkPolicy = '';
  const head = ctx.el('div', 'pg-settings-card-head');
  head.append(ctx.el('h2', '', '网络访问与限流'), ctx.el('p', 'muted', '设置仅用于本站访问控制。默认不信任转发来源，也不额外限制时间窗口。'));
  host.append(head);
  root.replaceChildren(host);
  const failure = ctx.el('p', 'error-box'); failure.hidden = true; failure.setAttribute('role', 'alert');
  const status = ctx.el('p', 'muted', '正在读取网络策略…'); status.setAttribute('role', 'status'); host.append(failure, status);
  const form = ctx.el('form', 'management-page-editor'); form.id = 'network-policy-form'; host.append(form);
  let busy = false; let needsRepair = false; let loaded = false; let dirtyBar = null; let savedSnapshotData = null;
  const error = caught => { if (active() && caught?.name !== 'AbortError') { failure.hidden = false; failure.textContent = caught?.message || '网络设置暂不可用，请稍后重试。'; } };
  function setBusy(value) {
    busy = value;
    for (const input of form.querySelectorAll('input,textarea,select,button')) {
      if (input.classList.contains('pg-dirty-reset')) continue;
      input.disabled = value || !loaded || (!ipEnabled && (proxySection.contains(input) || ruleSection.contains(input)))
        || (!limitsEnabled && limitSection.contains(input));
    }
    save.disabled = value || !loaded || (!ipEnabled && !limitsEnabled) || (needsRepair && (!ipEnabled || !limitsEnabled));
    dirtyBar?.setBusy(value);
    if (!value) dirtyBar?.refresh();
  }
  function field(parent, text, input) {
    const wrap = ctx.el('div', 'field'); const label = ctx.el('label', '', text);
    label.append(input); wrap.append(label); parent.append(wrap); return input;
  }
  function select(parent, label, name, values, value) {
    const input = ctx.el('select'); input.name = name;
    for (const [key, text] of values) { const option = ctx.el('option', '', text); option.value = key; input.append(option); }
    input.value = values.some(([key]) => key === value) ? value : values[0][0];
    return field(parent, label, input);
  }
  function input(parent, label, name, value = '', type = 'text') {
    const node = ctx.el('input'); node.type = type; node.name = name; node.value = value; return field(parent, label, node);
  }
  function button(label, action, className = 'secondary small') {
    const node = ctx.el('button', 'button ' + className, label); node.type = 'button'; node.addEventListener('click', action); return node;
  }

  const proxySection = ctx.el('section', 'pg-subcard'); proxySection.append(ctx.el('h3', '', '可信反向代理'));
  const proxies = ctx.el('textarea'); proxies.id = 'network-trusted-proxies'; proxies.name = 'trusted_proxies'; proxies.rows = 4; proxies.maxLength = 12000;
  proxies.placeholder = '每行填写一个实际受控代理的 IP 或 CIDR'; field(proxySection, '代理 IP / 网段', proxies);
  proxySection.append(ctx.el('p', 'muted form-hint', '仅填写你实际管理的反向代理网段，不要填写 0.0.0.0/0 或 ::/0。留空时忽略转发头；保存不会修改服务器或代理配置。')); form.append(proxySection);
  proxySection.hidden = !ipEnabled;

  const ruleSection = ctx.el('section', 'pg-subcard'); ruleSection.append(ctx.el('h3', '', 'IP 与网段规则'));
  ruleSection.append(ctx.el('p', 'muted form-hint', '同一地址同时命中本页规则时，允许规则优先；原有单 IP 封禁仍然有效。到期规则不再生效，时间按当前设备时区显示。'));
  const ruleRows = ctx.el('div'); ruleRows.id = 'network-rule-rows'; ruleSection.append(ruleRows);
  ruleSection.append(button('添加访问规则', () => { if (!busy && active()) { addRule(); dirtyBar?.refresh(); } })); form.append(ruleSection);
  ruleSection.hidden = !ipEnabled;
  function addRule(value = {}) {
    const row = ctx.el('fieldset', 'management-page-editor pg-subcard network-rule-row'); row.append(ctx.el('legend', '', '访问规则'));
    const grid = ctx.el('div', 'form-grid');
    const action = select(grid, '处理方式', 'rule_action', ACTIONS, value.action || 'deny');
    const cidr = input(grid, 'IP / CIDR 网段', 'rule_cidr', typeof value.cidr === 'string' ? value.cidr : ''); cidr.required = true; cidr.maxLength = 80; cidr.autocomplete = 'off';
    const expires = input(grid, '到期时间（可选）', 'rule_expires_at', localTime(value.expires_at), 'datetime-local');
    const reason = input(grid, '备注（可选）', 'rule_reason', typeof value.reason === 'string' ? value.reason : ''); reason.maxLength = 200;
    row.append(grid, button('移除此规则', () => { if (!busy && active()) { row.remove(); dirtyBar?.refresh(); } }, 'danger small'));
    ruleRows.append(row); row.fields = { action, cidr, expires, reason, originalExpiry: value.expires_at ?? null, originalLocal: expires.value };
  }

  const limitSection = ctx.el('section', 'pg-subcard'); limitSection.append(ctx.el('h3', '', '操作频率'));
  limitSection.append(ctx.el('p', 'muted form-hint', '使用按 UTC 对齐的固定时间窗口，所有上限同时适用。账号规则用于登录名或已登录账号，访客上传请配置 IP 规则。原有登录安全限制仍保留。'));
  const limitRows = ctx.el('div'); limitRows.id = 'network-limit-rows'; limitSection.append(limitRows);
  limitSection.append(button('添加频率限制', () => { if (!busy && active()) { addLimit(); dirtyBar?.refresh(); } })); form.append(limitSection);
  limitSection.hidden = !limitsEnabled;
  function addLimit(value = {}) {
    const row = ctx.el('fieldset', 'management-page-editor pg-subcard network-limit-row'); row.append(ctx.el('legend', '', '频率限制'));
    const grid = ctx.el('div', 'form-grid');
    const action = select(grid, '操作', 'limit_action', EVENTS, value.action || 'upload');
    const scope = select(grid, '统计范围', 'limit_scope', SCOPES, value.scope || 'ip');
    const window = select(grid, '时间窗口', 'limit_window', WINDOWS, value.window || 'hour');
    const maximum = input(grid, '最多次数', 'limit_maximum', String(Number.isSafeInteger(value.maximum) ? value.maximum : 100), 'number'); maximum.required = true; maximum.min = '1'; maximum.max = '100000'; maximum.step = '1';
    row.append(grid, button('移除此限制', () => { if (!busy && active()) { row.remove(); dirtyBar?.refresh(); } }, 'danger small'));
    limitRows.append(row); row.fields = { action, scope, window, maximum };
  }
  const save = ctx.el('button', 'button primary', '保存网络策略'); save.type = 'submit'; form.append(save);
  const retry = button('重新读取网络策略', () => loadPolicy()); retry.hidden = true; host.append(retry);
  dirtyBar = ctx.attachDirtyBar?.(form, {
    label: '保存网络策略',
    cleanText: '网络策略已保存。',
    existingSubmit: save,
    getSnapshot: () => JSON.stringify({
      trusted: proxies.value,
      rules: [...ruleRows.children].map((r) => [r.fields.action.value, r.fields.cidr.value, r.fields.expires.value, r.fields.reason.value]),
      limits: [...limitRows.children].map((r) => [r.fields.action.value, r.fields.scope.value, r.fields.window.value, r.fields.maximum.value]),
    }),
    onRevert: () => {
      if (!loaded || !savedSnapshotData) return;
      paint(savedSnapshotData);
      dirtyBar?.markClean();
    },
  });
  function paint(value) {
    if (!value || !Array.isArray(value.trusted_proxies) || !Array.isArray(value.rules) || !Array.isArray(value.limits)) throw new Error('网络策略响应格式无效。');
    savedSnapshotData = value;
    proxies.value = value.trusted_proxies.join('\n'); ruleRows.replaceChildren(); limitRows.replaceChildren();
    for (const rule of value.rules) addRule(rule);
    for (const limit of value.limits) addLimit(limit);
  }
  function payload() {
    const trusted = proxies.value.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
    if (ipEnabled && trusted.some(value => /\/(?:0)$/.test(value))) throw new Error('不能将整个互联网设为可信代理，请填写实际受控代理的 IP 或网段。');
    const rules = ipEnabled ? [...ruleRows.children].map(row => {
      const f = row.fields; const cidr = f.cidr.value.trim(); if (!cidr) throw new Error('每条访问规则都需要填写 IP 或 CIDR 网段。');
      return { cidr, action: f.action.value, expires_at: f.expires.value === f.originalLocal ? f.originalExpiry : utcTime(f.expires.value), reason: f.reason.value.trim() };
    }) : [];
    const limits = limitsEnabled ? [...limitRows.children].map(row => {
      const f = row.fields; const raw = f.maximum.value;
      if (!/^\d+$/.test(raw) || !Number.isSafeInteger(Number(raw)) || Number(raw) < 1 || Number(raw) > 100000) throw new Error('频率上限需为 1–100000 的整数。');
      return { action: f.action.value, scope: f.scope.value, window: f.window.value, maximum: Number(raw) };
    }) : [];
    return { ...(ipEnabled ? { trusted_proxies: trusted, rules } : {}), ...(limitsEnabled ? { limits } : {}) };
  }
  form.addEventListener('submit', async event => {
    event.preventDefault(); if (busy || !loaded || !active() || !form.reportValidity()) return;
    failure.hidden = true; status.textContent = '';
    try {
      const body = payload(); setBusy(true);
      const result = await request({ method: 'PATCH', body }); if (!active()) return;
      paint(result.network); dirtyBar?.markClean(true); needsRepair = false; status.textContent = '网络策略已保存。'; ctx.notify?.('网络策略已保存');
    } catch (caught) { error(caught); }
    finally { if (active()) setBusy(false); }
  });
  async function loadPolicy() {
    if (!active()) return; loaded = false; retry.disabled = true; failure.hidden = true; status.textContent = '正在读取网络策略…'; setBusy(true);
    try {
      const result = await request(); if (!active()) return; paint(result.network); loaded = true; needsRepair = result.needs_repair === true; retry.hidden = true;
      dirtyBar?.markClean();
      status.textContent = !ipEnabled && !limitsEnabled ? 'IP 规则和限流模块均已关闭。'
        : needsRepair && (!ipEnabled || !limitsEnabled) ? '当前网络策略格式异常。请先启用 IP 规则和限流模块后保存完整设置，或由服务器管理员在本机修复。'
          : needsRepair ? '当前网络策略格式异常。请核对并保存完整设置以修复；这里暂显示空策略。' : '';
    } catch (caught) { if (active() && caught?.name !== 'AbortError') { status.textContent = '策略尚未读取，已暂停编辑与保存。'; retry.hidden = false; } error(caught); }
    finally { if (active()) { setBusy(false); retry.disabled = false; } }
  }
  await loadPolicy();
}
