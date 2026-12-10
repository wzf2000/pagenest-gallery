function node(ctx, tag, className = '', text = '') { return ctx.el(tag, className, text); }
function active(ctx, root, version) { return root.isConnected && ctx.state.routeVersion === version; }
function action(ctx, text, className = 'secondary') { const button = node(ctx, 'button', 'button ' + className, text); button.type = 'button'; return button; }
function failure(ctx, root, message) { const box = node(ctx, 'p', 'error-box', message); box.setAttribute('role', 'alert'); root.append(box); return box; }
function safeNext(ctx) {
  const value = new URLSearchParams(location.search).get('next') || '/';
  try {
    const decoded = decodeURIComponent(value);
    if (!decoded.startsWith('/') || decoded.startsWith('//') || /[\\\x00-\x20\x7f]/.test(decoded)) return '/';
    const url = new URL(value, location.origin);
    if (url.origin !== location.origin || /^\/(?:consent(?:\/|$)|api(?:\/|$)|auth(?:\/|$))/.test(url.pathname)) return '/';
    return url.pathname + url.search;
  } catch { return '/'; }
}
async function refresh(ctx, consent) {
  if (typeof ctx.refreshSite === 'function') await ctx.refreshSite();
  else if (ctx.state.site) ctx.state.site.consent = consent;
}
function noticeText(ctx, root, text) {
  const paragraphs = String(text || '').split(/\n{2,}/);
  for (const paragraph of paragraphs) {
    const p = node(ctx, 'p', 'consent-notice');
    paragraph.split('\n').forEach((line, index) => { if (index) p.append(document.createElement('br')); p.append(document.createTextNode(line)); });
    root.append(p);
  }
}

export async function renderAccessConsent(ctx, container, version = ctx.state.routeVersion) {
  const root = node(ctx, 'section', 'content-width access-consent-content'); root.dataset.accessConsent = '';
  root.setAttribute('aria-labelledby', 'access-consent-title');
  const heading = node(ctx, 'h1', '', '访问确认'); heading.id = 'access-consent-title'; root.append(heading);
  container.replaceChildren(root);
  const loading = node(ctx, 'p', 'muted', '正在读取站点访问说明…'); root.append(loading);
  let consent;
  try { const result = await ctx.api('/api/consent'); consent = result.consent; }
  catch (error) { if (active(ctx, root, version)) { loading.remove(); failure(ctx, root, error.message || '暂时无法读取访问说明。'); } return; }
  if (!active(ctx, root, version)) return;
  loading.remove(); heading.textContent = consent.title || '访问确认';
  noticeText(ctx, root, consent.text);
  if (consent.unavailable) { failure(ctx, root, '站点的访问确认设置暂不可用，请联系管理员。'); return; }
  const next = safeNext(ctx);
  const continueToTarget = () => {
    if (ctx.state.site?.private && !ctx.state.user) {
      // A private share may use a legacy alias resolved only by the server.
      location.assign(next);
    } else {
      ctx.navigate(next);
    }
  };
  const controls = node(ctx, 'div', 'form-actions');
  const continuation = () => {
    const button = action(ctx, '继续访问', 'primary');
    button.addEventListener('click', async () => {
      button.disabled = true;
      try { await refresh(ctx, consent); if (active(ctx, root, version)) continueToTarget(); }
      catch (error) { if (active(ctx, root, version)) failure(ctx, root, error.message || '暂时无法刷新站点状态。'); }
      finally { if (button.isConnected) button.disabled = false; }
    });
    return button;
  };
  const decline = action(ctx, consent.accepted && consent.enabled ? '撤销同意' : '不同意并停止访问');
  decline.id = 'access-consent-decline';
  decline.addEventListener('click', async () => {
    decline.disabled = true;
    try {
      const result = await ctx.api('/api/consent', { method: 'DELETE' });
      await refresh(ctx, result.consent);
      if (!active(ctx, root, version)) return;
      root.replaceChildren(node(ctx, 'h1', '', '未确认访问'), node(ctx, 'p', '', '您尚未同意访问说明，本站内容将保持不可访问。此操作不会退出账号。'));
      const reconsider = action(ctx, '重新阅读说明'); reconsider.addEventListener('click', () => ctx.navigate('/consent?next=' + encodeURIComponent(next))); root.append(reconsider);
    } catch (error) { if (active(ctx, root, version)) failure(ctx, root, error.message || '暂时无法撤销同意，请重试。'); }
    finally { if (decline.isConnected) decline.disabled = false; }
  });
  if (!consent.enabled) { root.append(node(ctx, 'p', 'muted', '本站当前无需访问确认。')); controls.append(continuation()); root.append(controls); return; }
  root.append(node(ctx, 'p', 'muted', '这是年龄与访问意愿的自主确认，不是身份认证。已确认也仍需遵守账号和图片权限。'));
  if (consent.accepted) {
    root.append(node(ctx, 'p', 'notice-box', '您已确认当前版本的访问说明。'));
    controls.append(continuation(), decline); root.append(controls); return;
  }
  const form = node(ctx, 'form', 'access-consent-form'); form.id = 'access-consent-form';
  const label = node(ctx, 'label', 'checkbox-row');
  const checkbox = node(ctx, 'input'); checkbox.type = 'checkbox'; checkbox.required = true; checkbox.id = 'access-consent-age';
  label.append(checkbox, document.createTextNode(' 我已年满 ' + consent.min_age + ' 岁，并同意上述访问说明。'));
  form.append(label);
  const errorBox = node(ctx, 'p', 'error-box'); errorBox.hidden = true; errorBox.setAttribute('role', 'alert'); form.append(errorBox);
  const submit = node(ctx, 'button', 'button primary', '同意并继续'); submit.type = 'submit'; submit.id = 'access-consent-accept';
  controls.append(submit, decline); form.append(controls); root.append(form);
  let submitted = false;
  form.addEventListener('submit', async event => {
    event.preventDefault(); if (submitted || !active(ctx, root, version) || !form.reportValidity()) return;
    errorBox.hidden = true; ctx.setBusy(form, true);
    try {
      const result = await ctx.api('/api/consent', { method: 'POST', body: { accept: true, version: consent.version } });
      submitted = true; consent = result.consent;
      await refresh(ctx, consent);
      if (active(ctx, root, version)) continueToTarget();
    } catch (error) {
      if (active(ctx, root, version)) {
        errorBox.textContent = submitted ? '确认已保存，但站点状态暂未刷新。请点击“继续访问”重试。' : error.message || '暂时无法确认访问，请重试。'; errorBox.hidden = false;
        if (submitted) controls.append(continuation());
      }
    } finally { if (form.isConnected) { ctx.setBusy(form, false); submit.disabled = submitted; } }
  });
}

export async function renderConsentAdmin(ctx, container, version = ctx.state.routeVersion) {
  const root = node(ctx, 'section', 'pg-settings-card settings-content'); root.dataset.consentAdmin = '';
  const head = node(ctx, 'div', 'pg-settings-card-head');
  head.append(node(ctx, 'h2', '', '访问年龄与同意屏'), node(ctx, 'p', 'muted', '默认关闭。每次保存都会更新说明版本，已确认的访客需要重新确认。此功能仅收集自主确认，不验证身份证或真实年龄。'));
  root.append(head);
  container.replaceChildren(root);
  let consent;
  try { consent = (await ctx.api('/api/manage/consent')).consent; }
  catch (error) { if (active(ctx, root, version)) failure(ctx, root, error.message || '无法读取访问确认设置。'); return; }
  if (!active(ctx, root, version)) return;
  if (consent.unavailable) root.append(node(ctx, 'p', 'error-box', '当前设置损坏。请完整填写四项设置后保存，以恢复访问确认。'));
  const form = node(ctx, 'form', 'account-settings-form'); form.id = 'consent-admin-form';
  const enabled = node(ctx, 'input'); enabled.type = 'checkbox'; enabled.checked = Boolean(consent.enabled); enabled.id = 'consent-admin-enabled';
  const enabledRow = node(ctx, 'label', 'checkbox-row check-option'); enabledRow.append(enabled, node(ctx, 'span', '', '启用访问确认')); form.append(enabledRow);
  const topGrid = node(ctx, 'div', 'form-grid'); form.append(topGrid);
  function fieldIn(parent, label, name, tag, value) {
    const row = node(ctx, 'div', 'field'); const caption = node(ctx, 'label', '', label); caption.htmlFor = 'consent-admin-' + name;
    const input = node(ctx, tag); input.id = caption.htmlFor; input.name = name; input.value = value; input.required = true;
    row.append(caption, input); parent.append(row); return input;
  }
  const age = fieldIn(topGrid, '最低年龄', 'age', 'input', consent.min_age); age.type = 'number'; age.min = '13'; age.max = '99'; age.step = '1';
  const title = fieldIn(topGrid, '确认标题', 'title', 'input', consent.title); title.maxLength = 120;
  const text = fieldIn(form, '访问说明', 'text', 'textarea', consent.text); text.maxLength = 10000; text.rows = 8;
  form.append(node(ctx, 'p', 'muted form-hint', '只展示纯文本。关闭同意屏不会改变私站登录、相册密码或图片权限。'));
  const errorBox = node(ctx, 'p', 'error-box'); errorBox.hidden = true; errorBox.setAttribute('role', 'alert'); form.append(errorBox);
  const submit = node(ctx, 'button', 'button primary', '保存访问确认设置'); submit.type = 'submit'; form.append(submit); root.append(form);
  const dirtyBar = ctx.attachDirtyBar?.(form, {
    label: '保存访问确认设置',
    cleanText: '访问确认设置已保存',
    existingSubmit: submit,
  });
  const actor = ctx.state.user?.id;
  form.addEventListener('submit', async event => {
    event.preventDefault(); if (!active(ctx, root, version) || actor !== ctx.state.user?.id || !form.reportValidity()) return;
    ctx.setBusy(form, true); dirtyBar?.setBusy(true); errorBox.hidden = true;
    try {
      const result = await ctx.api('/api/manage/consent', { method: 'PATCH', body: { enabled: enabled.checked, min_age: Number(age.value), title: title.value, text: text.value } });
      await refresh(ctx, result.consent);
      if (active(ctx, root, version)) { dirtyBar?.markClean(true); ctx.notify('访问确认设置已保存，旧版本同意已失效。'); }
    } catch (error) { if (active(ctx, root, version)) { errorBox.textContent = error.message || '无法保存访问确认设置。'; errorBox.hidden = false; } }
    finally { if (form.isConnected) { ctx.setBusy(form, false); dirtyBar?.setBusy(false); dirtyBar?.refresh(); } }
  });
}
