// Two-column grouped settings/admin shell and sticky dirty-save bar controller.

function createEl(ctx, tag, className = '', text) {
  if (typeof ctx?.el === 'function') {
    return ctx.el(tag, className, text === undefined ? '' : text);
  }
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== '') node.textContent = String(text);
  return node;
}

function tr(ctx, text) {
  return typeof ctx?.t === 'function' ? ctx.t(text) : text;
}

function navIcon(name) {
  const icons = {
    user: ['M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2', 'M12 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8Z'],
    lock: ['M7 11V7a5 5 0 0 1 10 0v4', 'M5 11h14v10H5z'],
    shield: ['M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10Z'],
    link: ['M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71', 'M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71'],
    sliders: ['M4 21v-7', 'M4 10V3', 'M12 21v-9', 'M12 8V3', 'M20 21v-5', 'M20 12V3', 'M1 14h6', 'M9 8h6', 'M17 16h6'],
    code: ['m8 8-4 4 4 4', 'm16 8 4 4-4 4', 'm13 5-2 14'],
    grid: ['M3 3h7v7H3z', 'M14 3h7v7h-7z', 'M3 14h7v7H3z', 'M14 14h7v7h-7z'],
    image: ['M3 5h18v14H3z', 'm3 15 5-5 5 6 3-3 5 5', 'M16 8h.01'],
    users: ['M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2', 'M9 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8Z', 'M22 21v-2a4 4 0 0 0-3-3.87', 'M16 3.13a4 4 0 0 1 0 7.75'],
    folder: ['M3 7a2 2 0 0 1 2-2h5l2 3h7a2 2 0 0 1 2 2v9H3V7Z'],
    tag: ['M20.59 13.41 13.42 20.58a2 2 0 0 1-2.83 0L2 12V2h10l8.59 8.59a2 2 0 0 1 0 2.82Z', 'M7 7h.01'],
    brand: ['M12 2l2.4 7.4H22l-6.2 4.5 2.4 7.4L12 16.8 5.8 21.3l2.4-7.4L2 9.4h7.6Z'],
    file: ['M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8Z', 'M14 2v6h6', 'M8 13h8', 'M8 17h5'],
    globe: ['M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20Z', 'M2 12h20', 'M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10Z'],
    activity: ['M22 12h-4l-3 9L9 3l-3 9H2'],
    audit: ['M9 5H7a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V7a2 2 0 0 0-2-2h-2', 'M9 5a2 2 0 0 1 2-2h2a2 2 0 0 1 2 2v0a2 2 0 0 1-2 2h-2a2 2 0 0 1-2-2Z', 'M9 12h6', 'M9 16h4'],
    database: ['M4 6c0 1.66 3.58 3 8 3s8-1.34 8-3-3.58-3-8-3-8 1.34-8 3Z', 'M4 6v6c0 1.66 3.58 3 8 3s8-1.34 8-3V6', 'M4 12v6c0 1.66 3.58 3 8 3s8-1.34 8-3v-6'],
    trash: ['M3 6h18', 'M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2', 'M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6', 'M10 11v6', 'M14 11v6'],
    ban: ['M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20Z', 'm4.9 4.9 14.2 14.2'],
    check: ['M9 11l3 3L22 4', 'M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11'],
    sparkles: ['m12 3-1.9 5.8a2 2 0 0 1-1.3 1.3L3 12l5.8 1.9a2 2 0 0 1 1.3 1.3L12 21l1.9-5.8a2 2 0 0 1 1.3-1.3L21 12l-5.8-1.9a2 2 0 0 1-1.3-1.3Z'],
    chart: ['M3 3v18h18', 'M7 16v-4', 'M12 16V8', 'M17 16v-6'],
    monitor: ['M3 4h18a1 1 0 0 1 1 1v11a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1Z', 'M8 21h8', 'M12 17v4'],
  };
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  for (const [k, v] of Object.entries({
    viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
    'stroke-width': '1.65', 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true',
  })) {
    svg.setAttribute(k, v);
  }
  for (const d of icons[name] || icons.sliders) {
    const path = document.createElementNS(svg.namespaceURI, 'path');
    path.setAttribute('d', d);
    svg.append(path);
  }
  return svg;
}

function isItemActive(item, mode) {
  if (item.id === mode) return true;
  return Array.isArray(item.activeWhen) && item.activeWhen.includes(mode);
}

export function renderTwoColumnShell(ctx, view, {
  kind = 'settings',
  mode = '',
  title = '设置',
  subtitle = '',
  groups = [],
  returnLink = null,
  contentId = 'settings-content',
  navLabel = '设置分组导航',
} = {}) {
  const nonEmptyGroups = groups.filter((group) => Array.isArray(group?.items) && group.items.length > 0);
  const shell = createEl(ctx, 'section', `content-width pg-settings-shell pg-settings-shell-${kind}`);
  shell.dataset.settingsShell = kind;

  const header = createEl(ctx, 'header', 'pg-settings-header');
  const headingCopy = createEl(ctx, 'div', 'pg-settings-header-copy');
  const heading = createEl(ctx, 'h1', '', tr(ctx, title));
  heading.dataset.i18n = title;
  headingCopy.append(heading);
  if (subtitle) {
    const sub = createEl(ctx, 'p', 'muted pg-settings-subtitle', tr(ctx, subtitle));
    sub.dataset.i18n = subtitle;
    headingCopy.append(sub);
  }
  header.append(headingCopy);

  if (returnLink?.path && returnLink?.label) {
    const link = typeof ctx?.routeLink === 'function'
      ? ctx.routeLink(tr(ctx, returnLink.label), returnLink.path, 'button ghost small settings-return')
      : createEl('a', 'button ghost small settings-return', tr(ctx, returnLink.label));
    if (!link.getAttribute('href')) link.href = returnLink.path;
    link.dataset.i18n = returnLink.label;
    header.append(link);
  }

  // Mobile compact switcher (< 1024px)
  const mobileBar = createEl(ctx, 'div', 'pg-settings-mobile-bar');
  const selectId = `pg-settings-mobile-select-${kind}`;
  const mobileLabel = createEl(ctx, 'label', 'screen-reader-only', tr(ctx, navLabel));
  mobileLabel.htmlFor = selectId;
  mobileLabel.dataset.i18n = navLabel;

  const select = createEl(ctx, 'select', 'pg-settings-mobile-select');
  select.id = selectId;
  select.setAttribute('aria-label', tr(ctx, navLabel));

  let activeGroup = null;
  let activePath = '';

  for (const group of nonEmptyGroups) {
    const optgroup = document.createElement('optgroup');
    optgroup.label = tr(ctx, group.label);
    for (const item of group.items) {
      const option = createEl(ctx, 'option', '', tr(ctx, item.label));
      option.value = item.path;
      if (isItemActive(item, mode)) {
        activeGroup = group;
        activePath = item.path;
      }
      optgroup.append(option);
    }
    select.append(optgroup);
  }
  if (activePath) select.value = activePath;
  select.addEventListener('change', () => {
    if (!select.value) return;
    if (typeof ctx?.navigate === 'function') ctx.navigate(select.value);
    else location.assign(select.value);
  });
  mobileBar.append(mobileLabel, select);

  if (activeGroup && activeGroup.items.length > 1) {
    const pills = createEl(ctx, 'nav', 'pg-settings-mobile-pills');
    pills.setAttribute('aria-label', tr(ctx, activeGroup.label));
    for (const item of activeGroup.items) {
      const active = isItemActive(item, mode);
      const pill = typeof ctx?.routeLink === 'function'
        ? ctx.routeLink(tr(ctx, item.label), item.path, `pg-settings-mobile-pill${active ? ' active' : ''}`)
        : createEl('a', `pg-settings-mobile-pill${active ? ' active' : ''}`, tr(ctx, item.label));
      if (!pill.getAttribute('href')) pill.href = item.path;
      pill.dataset.i18n = item.label;
      if (active) pill.setAttribute('aria-current', 'page');
      pills.append(pill);
    }
    mobileBar.append(pills);
  }

  const layout = createEl(ctx, 'div', 'pg-settings-layout');
  const nav = createEl(ctx, 'nav', 'pg-settings-nav');
  nav.setAttribute('aria-label', tr(ctx, navLabel));

  for (const group of nonEmptyGroups) {
    const groupBox = createEl(ctx, 'div', 'pg-settings-group');
    const groupTitle = createEl(ctx, 'p', 'pg-settings-group-label', tr(ctx, group.label));
    groupTitle.dataset.i18n = group.label;
    const list = createEl(ctx, 'ul', 'pg-settings-nav-list');
    for (const item of group.items) {
      const li = createEl(ctx, 'li');
      const active = isItemActive(item, mode);
      const link = typeof ctx?.routeLink === 'function'
        ? ctx.routeLink('', item.path, `pg-settings-nav-item${active ? ' active' : ''}`)
        : createEl('a', `pg-settings-nav-item${active ? ' active' : ''}`);
      if (!link.getAttribute('href')) link.href = item.path;
      if (active) link.setAttribute('aria-current', 'page');
      const iconWrap = createEl(ctx, 'span', 'pg-settings-nav-icon');
      iconWrap.setAttribute('aria-hidden', 'true');
      iconWrap.append(navIcon(item.icon || 'sliders'));
      const text = createEl(ctx, 'span', 'pg-settings-nav-text', tr(ctx, item.label));
      text.dataset.i18n = item.label;
      link.append(iconWrap, text);
      li.append(link);
      list.append(li);
    }
    groupBox.append(groupTitle, list);
    nav.append(groupBox);
  }

  const main = createEl(ctx, 'div', `pg-settings-main${kind === 'manage' ? ' management-content' : ' account-settings-content'}`);
  main.id = contentId;
  layout.append(nav, main);
  shell.append(header, mobileBar, layout);
  view.replaceChildren(shell);
  return { shell, nav, main, mobileBar };
}

function captureFormControls(form) {
  const entries = [];
  const controls = [...form.querySelectorAll('input, select, textarea')].filter(
    (node) => !node.closest('.pg-dirty-save-bar') && node.type !== 'file' && node.type !== 'button' && node.type !== 'submit' && node.type !== 'reset',
  );
  for (const node of controls) {
    if (node.type === 'checkbox' || node.type === 'radio') {
      entries.push({ node, kind: 'checked', value: Boolean(node.checked), disabled: Boolean(node.disabled) });
    } else {
      entries.push({ node, kind: 'value', value: node.value ?? '', disabled: Boolean(node.disabled) });
    }
  }
  return entries;
}

function serializeFormControls(entries) {
  return JSON.stringify(entries.map((item) => [
    item.node.name || item.node.id || '',
    item.kind === 'checked' ? item.node.checked : item.node.value,
  ]));
}

export function attachDirtySaveBar(form, options = {}) {
  if (!form || !(form instanceof HTMLFormElement)) return null;
  const ctx = options.ctx || null;
  const label = options.label || '保存修改';
  const resetLabel = options.resetLabel || '还原更改';
  const dirtyText = options.dirtyText || '有未保存的更改';
  const cleanText = options.cleanText || '设置已保存';
  const existingSubmit = options.existingSubmit || form.querySelector('button[type="submit"]');
  const getSnapshot = typeof options.getSnapshot === 'function' ? options.getSnapshot : null;
  const onRevert = typeof options.onRevert === 'function' ? options.onRevert : null;

  const bar = createEl(ctx, 'div', 'pg-dirty-save-bar settings-save-bar');
  bar.dataset.dirty = 'false';

  const info = createEl(ctx, 'div', 'pg-dirty-save-info');
  const dot = createEl(ctx, 'span', 'pg-dirty-dot');
  dot.setAttribute('aria-hidden', 'true');
  const status = createEl(ctx, 'span', 'pg-dirty-label');
  status.setAttribute('role', 'status');
  status.setAttribute('aria-live', 'polite');
  info.append(dot, status);

  const actions = createEl(ctx, 'div', 'pg-dirty-save-actions');
  const resetBtn = createEl(ctx, 'button', 'button secondary small pg-dirty-reset', tr(ctx, resetLabel));
  resetBtn.type = 'button';
  resetBtn.dataset.i18n = resetLabel;
  resetBtn.hidden = true;

  let submitBtn = existingSubmit;
  if (!submitBtn) {
    submitBtn = createEl(ctx, 'button', 'button primary', tr(ctx, label));
    submitBtn.type = 'submit';
    if (options.submitId) submitBtn.id = options.submitId;
  } else {
    submitBtn.classList.add('pg-dirty-submit');
  }
  actions.append(resetBtn, submitBtn);
  bar.append(info, actions);

  if (options.insertBefore && options.insertBefore.parentElement === form) {
    form.insertBefore(bar, options.insertBefore);
  } else if (existingSubmit && existingSubmit.parentElement === form && !options.appendToEnd) {
    // Replace position cleanly without leaving an empty wrapper behind
    form.append(bar);
  } else {
    form.append(bar);
  }

  let baselineEntries = captureFormControls(form);
  let baselineSignature = getSnapshot ? String(getSnapshot()) : serializeFormControls(baselineEntries);
  let customBaseline = options.initialBaseline ?? null;
  let dirty = false;
  let busy = false;
  let savedFlashTimer = 0;

  function computeDirty() {
    if (getSnapshot) {
      return String(getSnapshot()) !== baselineSignature;
    }
    const currentEntries = captureFormControls(form);
    if (currentEntries.length !== baselineEntries.length) return true;
    return serializeFormControls(currentEntries) !== baselineSignature;
  }

  function sync(showSavedNotice = false) {
    dirty = computeDirty();
    bar.dataset.dirty = dirty ? 'true' : 'false';
    form.dataset.dirty = dirty ? 'true' : 'false';
    resetBtn.hidden = !dirty;
    resetBtn.disabled = busy || !dirty;
    if (dirty) {
      clearTimeout(savedFlashTimer);
      status.textContent = tr(ctx, dirtyText);
    } else if (showSavedNotice) {
      status.textContent = tr(ctx, cleanText);
      clearTimeout(savedFlashTimer);
      savedFlashTimer = setTimeout(() => {
        if (bar.isConnected && !dirty) status.textContent = '';
      }, 2600);
    } else {
      status.textContent = '';
    }
  }

  function markClean(nextSaved = false, nextCustomBaseline = undefined) {
    if (nextCustomBaseline !== undefined) customBaseline = nextCustomBaseline;
    baselineEntries = captureFormControls(form);
    baselineSignature = getSnapshot ? String(getSnapshot()) : serializeFormControls(baselineEntries);
    sync(nextSaved);
  }

  function revert() {
    if (!dirty || busy || form.dataset.busy === '1') return;
    if (onRevert) {
      onRevert(customBaseline);
    } else {
      for (const entry of baselineEntries) {
        if (!entry.node.isConnected) continue;
        if (entry.kind === 'checked') entry.node.checked = entry.value;
        else entry.node.value = entry.value;
        entry.node.setCustomValidity?.('');
        entry.node.dispatchEvent(new Event('input', { bubbles: true }));
        entry.node.dispatchEvent(new Event('change', { bubbles: true }));
      }
    }
    for (const err of form.querySelectorAll('[data-error], [data-manage-error], .error-box')) {
      err.hidden = true;
    }
    sync(false);
  }

  resetBtn.addEventListener('click', revert);
  form.addEventListener('input', () => sync(false));
  form.addEventListener('change', () => sync(false));
  sync(false);

  return {
    bar,
    submitBtn,
    resetBtn,
    markClean,
    refresh: () => sync(false),
    revert,
    isDirty: () => dirty,
    setBusy(on) {
      busy = Boolean(on);
      submitBtn.disabled = busy;
      resetBtn.disabled = busy || !dirty;
    },
  };
}

/** Accessible secondary confirmation <dialog> for destructive actions (no browser window.confirm). */
export function openConfirmModal(ctx, {
  title = '确认操作',
  message = '',
  notice = '',
  confirmLabel = '确认',
  cancelLabel = '取消',
  danger = false,
  onConfirm = null,
} = {}) {
  return new Promise((resolve) => {
    const opener = document.activeElement;
    let dialog = document.getElementById('pg-confirm-dialog');
    if (!dialog) {
      dialog = createEl(ctx, 'dialog', 'modal pg-confirm-dialog');
      dialog.id = 'pg-confirm-dialog';
      document.body.append(dialog);
    }
    dialog.className = 'modal pg-confirm-dialog';
    dialog.setAttribute('aria-labelledby', 'pg-confirm-title');

    const head = createEl(ctx, 'div', 'modal-header');
    const titleEl = createEl(ctx, 'h2', '', tr(ctx, title));
    titleEl.id = 'pg-confirm-title';
    const closeBtn = createEl(ctx, 'button', 'close-button', '×');
    closeBtn.type = 'button';
    closeBtn.setAttribute('aria-label', tr(ctx, '关闭'));
    head.append(titleEl, closeBtn);

    const body = createEl(ctx, 'div', 'modal-body');
    if (message) body.append(createEl(ctx, 'p', '', message));
    if (notice) body.append(createEl(ctx, 'div', danger ? 'notice pg-confirm-warning' : 'notice', notice));
    const errBox = createEl(ctx, 'div', 'error-box');
    errBox.hidden = true;
    errBox.setAttribute('role', 'alert');
    body.append(errBox);

    const actions = createEl(ctx, 'div', 'form-actions pg-confirm-actions');
    const cancelBtn = createEl(ctx, 'button', 'button ghost', tr(ctx, cancelLabel));
    cancelBtn.type = 'button';
    const confirmBtn = createEl(ctx, 'button', `button ${danger ? 'danger' : 'primary'}`, tr(ctx, confirmLabel));
    confirmBtn.type = 'button';
    confirmBtn.id = 'pg-confirm-submit';
    actions.append(cancelBtn, confirmBtn);
    body.append(actions);

    dialog.replaceChildren(head, body);

    let settled = false;
    let busy = false;
    const finish = (confirmed) => {
      if (settled) return;
      settled = true;
      if (dialog.open) dialog.close();
      if (opener && typeof opener.focus === 'function' && opener.isConnected) {
        opener.focus({ preventScroll: true });
      }
      resolve(confirmed);
    };

    cancelBtn.addEventListener('click', () => { if (!busy) finish(false); });
    closeBtn.addEventListener('click', () => { if (!busy) finish(false); });
    dialog.addEventListener('cancel', (event) => {
      event.preventDefault();
      if (!busy) finish(false);
    }, { once: true });

    confirmBtn.addEventListener('click', async () => {
      if (busy) return;
      if (typeof onConfirm !== 'function') {
        finish(true);
        return;
      }
      busy = true;
      errBox.hidden = true;
      confirmBtn.disabled = true;
      cancelBtn.disabled = true;
      closeBtn.disabled = true;
      try {
        await onConfirm();
        finish(true);
      } catch (caught) {
        errBox.hidden = false;
        errBox.textContent = caught?.message || tr(ctx, '操作失败，请稍后重试。');
        confirmBtn.disabled = false;
        cancelBtn.disabled = false;
        closeBtn.disabled = false;
        busy = false;
      }
    });

    if (typeof dialog.showModal === 'function') dialog.showModal();
    else dialog.setAttribute('open', '');
    (danger ? cancelBtn : confirmBtn).focus({ preventScroll: true });
  });
}
