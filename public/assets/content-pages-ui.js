const ALLOWED_TAGS = new Set(['P', 'BR', 'H2', 'H3', 'H4', 'UL', 'OL', 'LI', 'BLOCKQUOTE', 'PRE', 'CODE', 'STRONG', 'EM', 'A']);

function safeHref(value) {
  if (typeof value !== 'string' || !value || value.length > 2048 || value.trim() !== value) return null;
  let decoded;
  try { decoded = decodeURIComponent(value); } catch { return null; }
  if (/[\u0000-\u0020\u007f\\]/.test(value) || /[\u0000-\u001f\u007f\\]/.test(decoded) || decoded.startsWith('//')) return null;
  if (value.startsWith('#')) return /^#[A-Za-z0-9_:%.-]+$/.test(value) ? value : null;
  if (/^mailto:/i.test(value)) return /^mailto:[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9.-]+$/.test(value) ? value : null;
  try {
    const url = new URL(value, location.origin);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return null;
    if (value.startsWith('/')) return value.startsWith('//') ? null : value;
    return /^https?:\/\//i.test(value) ? value : null;
  } catch { return null; }
}

// The server renderer owns this format. An inert template and a second fixed
// element/attribute allowlist keep unexpected markup out of the live document.
function renderedNodes(html) {
  const fragment = document.createDocumentFragment();
  if (typeof html !== 'string' || html.length > 1000000) return fragment;
  const template = document.createElement('template'); template.innerHTML = html;
  let budget = 100000;
  function copy(node, parent, depth = 0) {
    if (--budget < 0 || depth > 32) return;
    if (node.nodeType === Node.TEXT_NODE) { parent.append(document.createTextNode(node.nodeValue || '')); return; }
    if (node.nodeType !== Node.ELEMENT_NODE || !ALLOWED_TAGS.has(node.tagName)) return;
    let current;
    if (node.tagName === 'A') {
      const href = safeHref(node.getAttribute('href'));
      if (href === null) { for (const child of node.childNodes) copy(child, parent, depth + 1); return; }
      current = document.createElement('a'); current.href = href; current.rel = 'nofollow noopener noreferrer';
    } else current = document.createElement(node.tagName.toLowerCase());
    for (const child of node.childNodes) copy(child, current, depth + 1);
    parent.append(current);
  }
  for (const child of template.content.childNodes) copy(child, fragment);
  return fragment;
}

export function renderContentPage(ctx, root, page, version = ctx.state.routeVersion) {
  if (ctx.state.routeVersion !== version || !root.isConnected) return;
  const article = ctx.el('article', 'content-width settings-content public-page'); article.dataset.contentPage = '';
  article.append(ctx.el('h1', '', page?.title || '页面'));
  const content = ctx.el('div', 'page-rendered-content');
  if (typeof page?.rendered_html === 'string') content.append(renderedNodes(page.rendered_html));
  else for (const paragraph of String(page?.body || '').split(/\n\s*\n/)) content.append(ctx.el('p', 'public-page-paragraph', paragraph));
  article.append(content); root.replaceChildren(article);
  document.title = String(page?.title || '页面') + ' - ' + (ctx.state.site?.name || '图床');
}

function field(ctx, form, name, label, value = '', { multiline = false, maximum = 200, required = true } = {}) {
  const row = ctx.el('div', 'field'); const caption = ctx.el('label', '', label); caption.htmlFor = 'page-editor-' + name;
  const input = ctx.el(multiline ? 'textarea' : 'input'); input.name = name; input.id = caption.htmlFor;
  input.value = value; input.required = required; input.maxLength = maximum;
  if (multiline) input.rows = 16;
  row.append(caption, input); form.append(row); return input;
}

function select(ctx, form, name, label, choices, value) {
  const row = ctx.el('div', 'field'); const caption = ctx.el('label', '', label); const input = ctx.el('select');
  input.id = 'page-editor-' + name; input.name = name; caption.htmlFor = input.id;
  for (const [key, text] of choices) { const option = ctx.el('option', '', text); option.value = key; input.append(option); }
  input.value = value; row.append(caption, input); form.append(row); return input;
}

export async function mountPageEditor(ctx, root, { pageId = null, version = ctx.state.routeVersion } = {}) {
  const actor = ctx.state.user?.id;
  const active = () => root.isConnected && ctx.state.routeVersion === version && ctx.state.user?.id === actor && ctx.state.user?.role === 'admin';
  if (!actor || ctx.state.user?.role !== 'admin' || ctx.state.features.custom_pages === false) {
    root.replaceChildren(ctx.el('p', 'error-box', '需要管理员登录并开启页面功能。')); return;
  }
  if (pageId !== null && (typeof pageId !== 'string' || !/^[a-f0-9]{20}$/.test(pageId))) {
    root.replaceChildren(ctx.el('p', 'error-box', '页面标识无效。')); return;
  }
  const section = ctx.el('section', 'pg-settings-card pg-settings-card-wide'); section.dataset.pageEditor = '';
  const head = ctx.el('div', 'pg-settings-card-head');
  head.append(ctx.el('h2', '', pageId ? '编辑内容页面' : '新建内容页面'), ctx.el('p', 'muted', '编写说明页面或政策文本，支持纯文本与安全 Markdown 预览。'));
  section.append(head);
  const loading = ctx.el('p', 'muted', '正在读取页面…'); section.append(loading); root.replaceChildren(section);
  const request = (path, options = {}) => ctx.api(path, { signal: ctx.state.routeController?.signal, ...options });
  let page = { title: '', slug: '', body: '', format: 'markdown', status: 'draft' };
  try {
    if (pageId !== null) { const result = await request('/api/manage/pages/' + pageId); if (!active()) return; page = result.page; }
    loading.remove(); if (!active()) return;
    const form = ctx.el('form', 'account-settings-form'); form.id = 'content-page-editor-form';
    const metaGrid = ctx.el('div', 'form-grid'); form.append(metaGrid);
    const title = field(ctx, metaGrid, '标题', 'title', page.title || '');
    const slug = field(ctx, metaGrid, '网址标识', 'slug', page.slug || '', { maximum: 80 }); slug.pattern = '[a-z0-9][a-z0-9-]{0,79}';
    const optionGrid = ctx.el('div', 'form-grid');
    const format = select(ctx, optionGrid, 'format', '正文格式', [['plain', '纯文本'], ['markdown', 'Markdown']], page.format || 'plain');
    const status = select(ctx, optionGrid, 'status', '发布状态', [['draft', '草稿'], ['published', '已发布']], page.status || 'draft');
    form.append(optionGrid);
    let dirtyBar = null;
    const body = field(ctx, form, 'body', '正文', page.body || '', { multiline: true, maximum: 30000, required: false });
    const toolbar = ctx.el('div', 'form-actions page-editor-toolbar'); toolbar.setAttribute('aria-label', '正文格式工具');
    const tools = [['加粗', '**', '**'], ['斜体', '*', '*'], ['标题', '\n## ', '\n'], ['列表', '\n- ', '\n'], ['引用', '\n> ', '\n'], ['代码', '\n```\n', '\n```\n'], ['链接', '[', '](https://example.com)']];
    for (const [label, before, after] of tools) {
      const button = ctx.el('button', 'button secondary small', label); button.type = 'button';
      button.addEventListener('click', () => {
        if (!active() || form.dataset.busy === '1') return;
        format.value = 'markdown'; const start = body.selectionStart; const end = body.selectionEnd;
        const selected = body.value.slice(start, end) || '文字';
        if (body.value.length - (end - start) + before.length + selected.length + after.length > 30000) return;
        body.setRangeText(before + selected + after, start, end, 'select'); body.focus();
        dirtyBar?.refresh();
      }); toolbar.append(button);
    }
    body.parentElement.after(toolbar);
    form.append(ctx.el('p', 'muted form-hint', 'Markdown 支持标题、列表、引用、代码、加粗、斜体和安全链接。HTML 会显示为文字。'));
    const actions = ctx.el('div', 'form-actions');
    const previewButton = ctx.el('button', 'button secondary', '预览正文'); previewButton.type = 'button'; previewButton.id = 'content-page-preview';
    const cancel = ctx.routeLink('返回页面列表', '/manage/pages', 'button secondary'); actions.append(previewButton, cancel);
    const save = ctx.el('button', 'button primary', '保存页面'); save.type = 'submit';
    const error = ctx.el('div', 'error-box'); error.hidden = true; error.setAttribute('role', 'alert'); error.dataset.error = '';
    const preview = ctx.el('section', 'public-page page-editor-preview'); preview.id = 'content-page-preview-content'; preview.hidden = true; preview.setAttribute('aria-label', '正文预览');
    form.append(actions, error, save); section.append(form, preview);
    dirtyBar = ctx.attachDirtyBar?.(form, {
      label: '保存页面',
      cleanText: '页面已保存',
      existingSubmit: save,
    });
    const busy = (value) => { form.dataset.busy = value ? '1' : '0'; previewButton.disabled = value; save.disabled = value; dirtyBar?.setBusy(value); };
    const payload = () => ({ title: title.value, slug: slug.value, body: body.value, format: format.value, status: status.value });
    const showError = (caught) => { if (active() && caught?.name !== 'AbortError') { error.textContent = caught?.message || '操作失败，请稍后再试。'; error.hidden = false; } };
    previewButton.addEventListener('click', async () => {
      if (!active() || form.dataset.busy === '1') return; busy(true); error.hidden = true;
      try {
        const result = await request('/api/manage/pages/preview', { method: 'POST', body: { body: body.value, format: format.value } });
        if (!active()) return; preview.replaceChildren(ctx.el('h2', '', '正文预览'), renderedNodes(result.preview?.rendered_html)); preview.hidden = false;
      } catch (caught) { showError(caught); } finally { if (active()) { busy(false); dirtyBar?.refresh(); } }
    });
    form.addEventListener('submit', async (event) => {
      event.preventDefault(); if (!active() || form.dataset.busy === '1' || !form.reportValidity()) return;
      busy(true); error.hidden = true;
      try {
        const result = await request('/api/manage/pages' + (pageId ? '/' + pageId : ''), { method: pageId ? 'PATCH' : 'POST', body: payload() });
        if (!active()) return; pageId = result.page.id; dirtyBar?.markClean(true); ctx.notify('页面已保存'); ctx.navigate('/manage/pages');
      } catch (caught) { showError(caught); } finally { if (active()) { busy(false); dirtyBar?.refresh(); } }
    });
  } catch (caught) {
    if (active() && caught?.name !== 'AbortError') { loading.textContent = caught?.message || '页面读取失败，请稍后重试。'; loading.className = 'error-box'; }
  }
}
