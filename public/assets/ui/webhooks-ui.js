// Admin Webhook registry, test dispatch, and delivery outbox inspector (/manage/webhooks).
import { openConfirmModal } from './settings-shell.js';

const PROVIDERS = [
  { id: 'custom', labelKey: '标准 JSON (HMAC-SHA256)' },
  { id: 'feishu', labelKey: '飞书自定义机器人 (Feishu)' },
  { id: 'telegram', labelKey: 'Telegram Bot API' },
  { id: 'discord', labelKey: 'Discord Webhook' },
];

const EVENT_LABELS = {
  'image.uploaded': '图片上传完成',
  'image.deleted': '图片彻底删除',
  'image.moderated': '内容审核变更',
  'share.created': '创建分享链接',
  'share.proofing_updated': '客户选片已更新',
  'share.limit_reached': '分享达到次数上限',
  'quota.warning': '存储配额告警',
  'auth.passkey_added': '新增通行密钥',
  'invite.redeemed': '邀请码被核销',
  'webhook.test': 'Webhook 测试事件',
};

function formatTime(iso, ctx) {
  if (!iso) return '—';
  try {
    const lang = ctx.currentLanguage?.() === 'en' ? 'en-US' : 'zh-CN';
    return new Intl.DateTimeFormat(lang, {
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    }).format(new Date(iso));
  } catch {
    return String(iso);
  }
}

function providerLabel(provider, t) {
  const match = PROVIDERS.find((item) => item.id === provider);
  return match ? t(match.labelKey) : String(provider || 'custom');
}

function eventLabel(event, t) {
  return EVENT_LABELS[event] ? t(EVENT_LABELS[event]) : event;
}

function deliveryStateBadge(ctx, state) {
  const { el, t } = ctx;
  if (state === 'sent') return el('span', 'pg-badge is-ok', t('已送达'));
  if (state === 'failed') return el('span', 'pg-badge is-danger', t('已失败'));
  return el('span', 'pg-badge is-warn', t('待投递'));
}

export async function renderWebhooksAdmin(ctx, content, version) {
  const { el, t, api, notify, makeButton, routeLink, state } = ctx;
  const active = () => content.isConnected && state.routeVersion === version;

  if (!state.features.webhooks) {
    content.replaceChildren(
      el(
        'section',
        'pg-settings-card empty-state',
        el('h2', '', t('Webhook 通知功能未开启')),
        el('p', 'muted', t('当前站点配置关闭了异步 Webhook 通知模块。')),
        routeLink(t('返回管理首页'), '/manage/settings', 'button secondary')
      )
    );
    return;
  }

  const root = el('div', 'pg-webhooks-admin');
  const head = el('div', 'pg-settings-card');
  const headTop = el('div', 'pg-settings-card-head');
  headTop.append(
    el('h1', 'settings-section-title', t('Webhook 通知系统')),
    el('p', 'muted', t('当站点发生图片上传、删除、审核、创建分享链接或配额告警时，写入异步队列并由 CLI 投递器推送通知。目标 URL 与签名密钥均经 AES-256-GCM 加密存储并强制执行 SSRF 防护。'))
  );
  head.append(headTop);

  // Create / Edit Form Card
  const formCard = el('section', 'pg-settings-card pg-webhook-form-card');
  const formHeading = el('h2', '', t('新建 Webhook 订阅'));
  const form = el('form', 'pg-webhook-form');
  form.id = 'webhook-form';

  const row1 = el('div', 'pg-webhook-form-grid');

  const nameField = el('div', 'field');
  const nameLbl = el('label', '', t('名称'));
  nameLbl.htmlFor = 'webhook-name';
  const nameInput = el('input');
  nameInput.id = 'webhook-name';
  nameInput.name = 'name';
  nameInput.required = true;
  nameInput.maxLength = 80;
  nameInput.placeholder = t('例如：图床审核通知群');
  nameField.append(nameLbl, nameInput);

  const provField = el('div', 'field');
  const provLbl = el('label', '', t('推送格式 (Provider)'));
  provLbl.htmlFor = 'webhook-provider';
  const provSelect = el('select');
  provSelect.id = 'webhook-provider';
  provSelect.name = 'provider';
  for (const item of PROVIDERS) {
    const opt = el('option', '', t(item.labelKey));
    opt.value = item.id;
    provSelect.append(opt);
  }
  provField.append(provLbl, provSelect);
  row1.append(nameField, provField);

  const urlField = el('div', 'field');
  const urlLbl = el('label', '', t('Webhook 目标 URL (HTTPS / HTTP)'));
  urlLbl.htmlFor = 'webhook-url';
  const urlInput = el('input');
  urlInput.id = 'webhook-url';
  urlInput.name = 'url';
  urlInput.type = 'url';
  urlInput.required = true;
  urlInput.maxLength = 4096;
  urlInput.placeholder = 'https://hooks.example.com/services/...';
  const urlHint = el('small', 'muted', t('禁止指向内网、回环或云元数据地址。编辑时留空将保留原加密地址。'));
  urlField.append(urlLbl, urlInput, urlHint);

  const secretField = el('div', 'field');
  const secretLbl = el('label', '', t('签名密钥 (Secret，可选)'));
  secretLbl.htmlFor = 'webhook-secret';
  const secretInput = el('input');
  secretInput.id = 'webhook-secret';
  secretInput.name = 'secret';
  secretInput.type = 'password';
  secretInput.maxLength = 512;
  secretInput.autocomplete = 'new-password';
  secretInput.placeholder = t('留空则不签名；custom 格式附带 X-PageNest-Signature-256');
  const clearSecretWrap = el('label', 'settings-checkbox check-option');
  clearSecretWrap.hidden = true;
  const clearSecretCheck = el('input');
  clearSecretCheck.type = 'checkbox';
  clearSecretCheck.name = 'clear_secret';
  clearSecretWrap.append(clearSecretCheck, el('span', '', t('清除已配置的签名密钥')));
  secretField.append(secretLbl, secretInput, clearSecretWrap);

  const eventsField = el('div', 'field');
  eventsField.append(el('span', 'pg-field-label', t('订阅事件')));
  const eventsWrap = el('div', 'pg-webhook-events-grid');
  const availableEvents = ['image.uploaded', 'image.deleted', 'image.moderated', 'share.created', 'share.proofing_updated', 'share.limit_reached', 'quota.warning', 'auth.passkey_added', 'invite.redeemed'];
  const eventChecks = new Map();
  for (const ev of availableEvents) {
    const lbl = el('label', 'settings-checkbox check-option');
    const cb = el('input');
    cb.type = 'checkbox';
    cb.name = 'events';
    cb.value = ev;
    cb.checked = ['image.uploaded', 'image.deleted', 'image.moderated'].includes(ev);
    lbl.append(cb, el('span', '', `${eventLabel(ev, t)} (${ev})`));
    eventsWrap.append(lbl);
    eventChecks.set(ev, cb);
  }
  eventsField.append(eventsWrap);

  const enabledWrap = el('label', 'settings-checkbox check-option');
  const enabledCheck = el('input');
  enabledCheck.type = 'checkbox';
  enabledCheck.id = 'webhook-enabled';
  enabledCheck.name = 'enabled';
  enabledCheck.checked = true;
  enabledWrap.append(enabledCheck, el('span', '', t('启用该 Webhook 订阅')));

  const formErr = el('div', 'error-box');
  formErr.dataset.error = '';
  formErr.hidden = true;

  const formActions = el('div', 'form-actions');
  const submitBtn = el('button', 'button primary', t('创建 Webhook'));
  submitBtn.type = 'submit';
  const cancelEditBtn = makeButton(t('取消编辑'), 'secondary', () => resetForm());
  cancelEditBtn.hidden = true;
  formActions.append(submitBtn, cancelEditBtn);

  form.append(row1, urlField, secretField, eventsField, enabledWrap, formErr, formActions);
  formCard.append(formHeading, form);

  // List Card
  const listCard = el('section', 'pg-settings-card pg-webhooks-list-card');
  listCard.append(el('h2', '', t('已配置 Webhook')));
  const hooksList = el('div', 'pg-webhooks-list');
  hooksList.id = 'webhooks-list';
  hooksList.append(el('p', 'muted', t('正在读取 Webhook 配置…')));
  listCard.append(hooksList);

  // Deliveries Card
  const deliveriesCard = el('section', 'pg-settings-card pg-webhooks-deliveries-card');
  const delHead = el('div', 'pg-webhooks-deliveries-head');
  delHead.append(el('h2', '', t('异步投递队列日志')));
  const delFilters = el('div', 'pg-webhooks-delivery-filters');

  const delStateSelect = el('select');
  delStateSelect.id = 'webhook-delivery-state';
  delStateSelect.setAttribute('aria-label', t('按投递状态筛选'));
  for (const [val, text] of [
    ['', t('全部状态')],
    ['pending', t('待投递')],
    ['sent', t('已送达')],
    ['failed', t('已失败')],
  ]) {
    const opt = el('option', '', text);
    opt.value = val;
    delStateSelect.append(opt);
  }

  const delHookSelect = el('select');
  delHookSelect.id = 'webhook-delivery-hook';
  delHookSelect.setAttribute('aria-label', t('按 Webhook 筛选'));
  delHookSelect.append(Object.assign(el('option', '', t('全部 Webhook')), { value: '' }));

  const refreshDelBtn = makeButton(t('刷新队列'), 'secondary small', () => loadDeliveries(delPage));
  delFilters.append(delStateSelect, delHookSelect, refreshDelBtn);
  delHead.append(delFilters);

  const delWrap = el('div', 'pg-webhooks-deliveries-wrap');
  delWrap.id = 'webhook-deliveries';
  const delPager = el('div', 'pg-webhooks-pager');

  deliveriesCard.append(delHead, delWrap, delPager);
  root.append(head, formCard, listCard, deliveriesCard);
  content.replaceChildren(root);

  let editingId = null;
  let hooks = [];
  let delPage = 1;

  function resetForm() {
    editingId = null;
    formHeading.textContent = t('新建 Webhook 订阅');
    submitBtn.textContent = t('创建 Webhook');
    cancelEditBtn.hidden = true;
    nameInput.value = '';
    provSelect.value = 'custom';
    urlInput.value = '';
    urlInput.required = true;
    secretInput.value = '';
    clearSecretWrap.hidden = true;
    clearSecretCheck.checked = false;
    enabledCheck.checked = true;
    for (const [ev, cb] of eventChecks.entries()) {
      cb.checked = ['image.uploaded', 'image.deleted', 'image.moderated'].includes(ev);
    }
    formErr.hidden = true;
  }

  function startEdit(hook) {
    editingId = hook.id;
    formHeading.textContent = `${t('编辑 Webhook')}：${hook.name}`;
    submitBtn.textContent = t('保存修改');
    cancelEditBtn.hidden = false;
    nameInput.value = hook.name || '';
    provSelect.value = hook.provider || 'custom';
    urlInput.value = '';
    urlInput.required = false;
    secretInput.value = '';
    clearSecretWrap.hidden = !hook.has_secret;
    clearSecretCheck.checked = false;
    enabledCheck.checked = Boolean(hook.enabled);
    const activeSet = new Set(Array.isArray(hook.events) ? hook.events : []);
    for (const [ev, cb] of eventChecks.entries()) {
      cb.checked = activeSet.has(ev);
    }
    formErr.hidden = true;
    formCard.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    nameInput.focus();
  }

  function syncHookFilterOptions() {
    const prev = delHookSelect.value;
    delHookSelect.replaceChildren(Object.assign(el('option', '', t('全部 Webhook')), { value: '' }));
    for (const hook of hooks) {
      const opt = el('option', '', hook.name);
      opt.value = hook.id;
      delHookSelect.append(opt);
    }
    if (hooks.some((h) => h.id === prev)) {
      delHookSelect.value = prev;
    }
  }

  function renderHooks() {
    syncHookFilterOptions();
    if (!hooks.length) {
      hooksList.replaceChildren(el('p', 'muted', t('尚未配置任何 Webhook，请在上方表单创建。')));
      return;
    }
    const frag = document.createDocumentFragment();
    for (const hook of hooks) {
      const card = el('article', 'pg-webhook-item');
      card.dataset.webhookId = hook.id;

      const top = el('div', 'pg-webhook-item-top');
      const titleGroup = el('div', 'pg-webhook-item-titlegroup');
      titleGroup.append(
        el('strong', '', hook.name),
        el('span', 'pg-badge is-accent', providerLabel(hook.provider, t)),
        el('span', hook.enabled ? 'pg-badge is-ok' : 'pg-badge is-muted', hook.enabled ? t('已启用') : t('已停用')),
        el('span', hook.has_secret ? 'pg-badge is-neutral' : 'pg-badge is-muted', hook.has_secret ? t('已签名') : t('无签名密钥'))
      );

      const stats = hook.stats || { pending: 0, sent: 0, failed: 0 };
      const statsLine = el(
        'span',
        'muted pg-tabular pg-webhook-stats',
        `${t('已送达')} ${stats.sent} · ${t('待投递')} ${stats.pending} · ${t('失败')} ${stats.failed}`
      );
      top.append(titleGroup, statsLine);

      const urlLine = el('div', 'pg-webhook-url muted', hook.url_masked || 'https://***');

      const eventsRow = el('div', 'pg-webhook-events-chips');
      for (const ev of hook.events || []) {
        eventsRow.append(el('span', 'pg-badge is-neutral', eventLabel(ev, t)));
      }

      const actions = el('div', 'pg-webhook-item-actions');
      const testBtn = makeButton(t('测试发送'), 'secondary small', async () => {
        testBtn.disabled = true;
        try {
          await api(`/api/manage/webhooks/${encodeURIComponent(hook.id)}/test`, { method: 'POST', body: {} });
          notify?.(t('已加入测试事件投递队列'));
          await loadHooks();
          await loadDeliveries(1);
        } catch (error) {
          notify?.(error.message || t('测试事件入队失败'), 'error');
        } finally {
          testBtn.disabled = false;
        }
      });
      testBtn.disabled = !hook.enabled;

      const toggleBtn = makeButton(hook.enabled ? t('停用') : t('启用'), 'ghost small', async () => {
        toggleBtn.disabled = true;
        try {
          await api(`/api/manage/webhooks/${encodeURIComponent(hook.id)}`, {
            method: 'PATCH',
            body: { enabled: !hook.enabled },
          });
          notify?.(hook.enabled ? t('已停用 Webhook') : t('已启用 Webhook'));
          await loadHooks();
        } catch (error) {
          notify?.(error.message || t('状态切换失败'), 'error');
        } finally {
          toggleBtn.disabled = false;
        }
      });

      const editBtn = makeButton(t('编辑'), 'secondary small', () => startEdit(hook));
      const delBtn = makeButton(t('删除'), 'danger small', async () => {
        await openConfirmModal(ctx, {
          title: t('删除 Webhook'),
          message: `${t('确认删除 Webhook')} “${hook.name}”？${t('关联的待投递与历史队列记录也会被清理。')}`,
          confirmLabel: t('确认删除'),
          cancelLabel: t('取消'),
          danger: true,
          onConfirm: async () => {
            await api(`/api/manage/webhooks/${encodeURIComponent(hook.id)}`, { method: 'DELETE' });
            if (editingId === hook.id) resetForm();
            notify?.(t('Webhook 已删除'));
            await loadHooks();
            await loadDeliveries(1);
          },
        });
      });

      actions.append(testBtn, editBtn, toggleBtn, delBtn);
      card.append(top, urlLine, eventsRow);
      if (hook.last_delivery?.last_error) {
        card.append(el('div', 'pg-webhook-last-error', `${t('最近错误')}：${hook.last_delivery.last_error}`));
      }
      card.append(actions);
      frag.append(card);
    }
    hooksList.replaceChildren(frag);
  }

  async function loadHooks() {
    try {
      const data = await api('/api/manage/webhooks');
      if (!active()) return;
      hooks = Array.isArray(data?.items) ? data.items : [];
      renderHooks();
    } catch (error) {
      if (!active()) return;
      hooksList.replaceChildren(el('div', 'error-box', error.message || t('无法读取 Webhook 列表')));
    }
  }

  async function loadDeliveries(pageNum = 1) {
    delPage = pageNum;
    const qs = new URLSearchParams({
      page: String(delPage),
      per_page: '15',
    });
    if (delStateSelect.value) qs.set('state', delStateSelect.value);
    if (delHookSelect.value) qs.set('webhook_id', delHookSelect.value);

    try {
      const data = await api('/api/manage/webhooks/deliveries?' + qs.toString());
      if (!active()) return;
      const items = Array.isArray(data?.items) ? data.items : [];
      if (!items.length) {
        delWrap.replaceChildren(el('p', 'muted', t('暂无符合条件的投递记录。')));
        delPager.replaceChildren();
        return;
      }

      const tableWrap = el('div', 'management-table-wrap manage-table-wrap');
      const table = el('table', 'management-table manage-table');
      const thead = el('thead');
      const headRow = el('tr');
      for (const h of [t('创建时间'), t('Webhook'), t('事件'), t('状态'), t('尝试次数'), t('投递/重试时间'), t('错误信息'), t('操作')]) {
        headRow.append(el('th', '', h));
      }
      thead.append(headRow);
      const tbody = el('tbody');
      for (const row of items) {
        const tr = el('tr');
        tr.dataset.deliveryId = row.id;
        const actionTd = el('td', 'pg-webhook-action-cell');
        if (row.state === 'failed') {
          const retryBtn = makeButton(t('重试'), 'secondary small', async () => {
            if (retryBtn.disabled) return;
            retryBtn.disabled = true;
            try {
              await api(`/api/manage/webhooks/deliveries/${encodeURIComponent(row.id)}/retry`, {
                method: 'POST',
                body: {},
              });
              if (!active()) return;
              notify?.(t('已重新加入投递队列'));
              await loadDeliveries(delPage);
            } catch (error) {
              if (!active()) return;
              notify?.(error?.message || t('重试投递失败'), 'error');
              retryBtn.disabled = false;
            }
          });
          retryBtn.dataset.retryDelivery = row.id;
          actionTd.append(retryBtn);
        } else {
          actionTd.append(el('span', 'muted', '—'));
        }
        tr.append(
          el('td', 'pg-tabular', formatTime(row.created_at, ctx)),
          el('td', '', row.webhook_name || row.webhook_id),
          el('td', '', el('code', '', row.event)),
          (() => {
            const td = el('td');
            td.append(deliveryStateBadge(ctx, row.state));
            return td;
          })(),
          el('td', 'pg-tabular', `${row.attempts ?? 0} / 5`),
          el('td', 'pg-tabular', formatTime(row.sent_at || row.next_attempt_at, ctx)),
          el('td', 'pg-webhook-err-cell', row.last_error || '—'),
          actionTd
        );
        tbody.append(tr);
      }
      table.append(thead, tbody);
      tableWrap.append(table);
      delWrap.replaceChildren(tableWrap);

      const pagerNodes = [];
      if ((data.pages || 1) > 1) {
        if (data.page > 1) {
          pagerNodes.push(makeButton(t('上一页'), 'secondary small', () => loadDeliveries(data.page - 1)));
        }
        pagerNodes.push(el('span', 'muted pg-tabular', `${data.page} / ${data.pages} (${data.total})`));
        if (data.page < data.pages) {
          pagerNodes.push(makeButton(t('下一页'), 'secondary small', () => loadDeliveries(data.page + 1)));
        }
      }
      delPager.replaceChildren(...pagerNodes);
    } catch (error) {
      if (!active()) return;
      delWrap.replaceChildren(el('div', 'error-box', error.message || t('无法读取投递队列日志')));
    }
  }

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (submitBtn.disabled) return;
    formErr.hidden = true;
    const selectedEvents = availableEvents.filter((ev) => eventChecks.get(ev)?.checked);
    if (!selectedEvents.length) {
      formErr.textContent = t('请至少选择一个订阅事件');
      formErr.hidden = false;
      return;
    }

    submitBtn.disabled = true;
    try {
      const payload = {
        name: nameInput.value.trim(),
        provider: provSelect.value,
        events: selectedEvents,
        enabled: enabledCheck.checked,
      };
      const rawUrl = urlInput.value.trim();
      if (editingId) {
        if (rawUrl) payload.url = rawUrl;
        if (clearSecretCheck.checked) payload.clear_secret = true;
        else if (secretInput.value !== '') payload.secret = secretInput.value;
        await api(`/api/manage/webhooks/${encodeURIComponent(editingId)}`, { method: 'PATCH', body: payload });
        notify?.(t('Webhook 配置已更新'));
      } else {
        payload.url = rawUrl;
        if (secretInput.value !== '') payload.secret = secretInput.value;
        await api('/api/manage/webhooks', { method: 'POST', body: payload });
        notify?.(t('Webhook 订阅已创建'));
      }
      resetForm();
      await loadHooks();
    } catch (error) {
      formErr.textContent = error.message || t('保存 Webhook 失败');
      formErr.hidden = false;
    } finally {
      submitBtn.disabled = false;
    }
  });

  delStateSelect.addEventListener('change', () => loadDeliveries(1));
  delHookSelect.addEventListener('change', () => loadDeliveries(1));

  await Promise.all([loadHooks(), loadDeliveries(1)]);
}
