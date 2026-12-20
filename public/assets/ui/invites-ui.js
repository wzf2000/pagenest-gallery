// Admin invite code governance console (/manage/invites).
import { openConfirmModal } from './settings-shell.js';

const MODE_META = {
  open: { label: '开放注册', tone: 'ok' },
  invite_only: { label: '仅限邀请码', tone: 'accent' },
  closed: { label: '暂停注册', tone: 'warn' },
};

const STATUS_META = {
  active: { label: '可用', tone: 'ok' },
  exhausted: { label: '已用尽', tone: 'neutral' },
  expired: { label: '已过期', tone: 'warn' },
  revoked: { label: '已吊销', tone: 'danger' },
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
    }).format(new Date(iso));
  } catch {
    return String(iso);
  }
}

export async function renderInvitesAdmin(ctx, content, version) {
  const { el, t, api, notify, makeButton, copyText, routeLink, bytes, state } = ctx;
  const active = () => content.isConnected && state.routeVersion === version && state.user?.role === 'admin';

  if (!state.features.invite_codes) {
    content.replaceChildren(
      el(
        'section',
        'pg-settings-card empty-state',
        el('h2', '', t('邀请码功能未开启')),
        el('p', 'muted', t('当前站点配置关闭了邀请码管理模块。')),
        routeLink(t('返回管理设置'), '/manage/settings', 'button secondary')
      )
    );
    return;
  }

  const root = el('div', 'pg-invites-admin');

  const headCard = el('section', 'pg-settings-card pg-settings-card-wide');
  const headTop = el('div', 'pg-settings-card-head pg-invites-head');
  const headText = el('div');
  const titleRow = el('div', 'pg-invites-title-row');
  titleRow.append(el('h1', 'settings-section-title', t('邀请码管理')));
  const modeBadge = el('span', 'pg-badge is-neutral', '—');
  modeBadge.id = 'invites-mode-badge';
  titleRow.append(modeBadge);
  headText.append(
    titleRow,
    el('p', 'muted', t('签发一次性或限次注册邀请码，支持设置有效期与新用户默认存储配额。系统仅保存 SHA-256 哈希，明文仅在签发时显示一次。'))
  );
  headTop.append(headText, routeLink(t('调整注册策略'), '/manage/settings', 'button secondary small'));
  headCard.append(headTop);

  // Create form card
  const formCard = el('section', 'pg-settings-card pg-settings-card-wide');
  formCard.append(el('h2', '', t('签发新邀请码')));
  const form = el('form', 'pg-invite-form');
  form.id = 'invite-create-form';

  const grid = el('div', 'pg-invite-form-grid');

  const labelField = el('div', 'field');
  const labelLbl = el('label', '', t('备注标签（可选）'));
  labelLbl.htmlFor = 'invite-label';
  const labelInput = el('input');
  labelInput.id = 'invite-label';
  labelInput.name = 'label';
  labelInput.maxLength = 80;
  labelInput.placeholder = t('例如：摄影团队内测');
  labelField.append(labelLbl, labelInput);

  const usesField = el('div', 'field');
  const usesLbl = el('label', '', t('可用次数（1–1000）'));
  usesLbl.htmlFor = 'invite-max-uses';
  const usesInput = el('input');
  usesInput.id = 'invite-max-uses';
  usesInput.name = 'max_uses';
  usesInput.type = 'number';
  usesInput.min = '1';
  usesInput.max = '1000';
  usesInput.step = '1';
  usesInput.value = '1';
  usesInput.required = true;
  usesField.append(usesLbl, usesInput);

  const expField = el('div', 'field');
  const expLbl = el('label', '', t('有效期'));
  expLbl.htmlFor = 'invite-expires-in';
  const expSelect = el('select');
  expSelect.id = 'invite-expires-in';
  expSelect.name = 'expires_in';
  for (const [val, text] of [
    ['none', t('永久有效')],
    ['1d', t('1 天')],
    ['7d', t('7 天')],
    ['30d', t('30 天')],
    ['90d', t('90 天')],
    ['1y', t('1 年')],
  ]) {
    const opt = el('option', '', text);
    opt.value = val;
    expSelect.append(opt);
  }
  expField.append(expLbl, expSelect);

  const quotaField = el('div', 'field');
  const quotaLbl = el('label', '', t('新用户配额 MiB（可选）'));
  quotaLbl.htmlFor = 'invite-quota-mb';
  const quotaInput = el('input');
  quotaInput.id = 'invite-quota-mb';
  quotaInput.name = 'default_quota_mb';
  quotaInput.type = 'number';
  quotaInput.min = '1';
  quotaInput.step = '1';
  quotaInput.placeholder = t('留空使用站点默认配额');
  quotaField.append(quotaLbl, quotaInput);

  grid.append(labelField, usesField, expField, quotaField);

  const formErr = el('div', 'error-box');
  formErr.dataset.error = '';
  formErr.hidden = true;
  formErr.setAttribute('role', 'alert');

  const actions = el('div', 'form-actions');
  const submitBtn = el('button', 'button primary', t('生成邀请码'));
  submitBtn.id = 'invite-create-submit';
  submitBtn.type = 'submit';
  actions.append(submitBtn);

  form.append(grid, formErr, actions);

  const createdBanner = el('div', 'pg-invite-created');
  createdBanner.id = 'invite-created-banner';
  createdBanner.hidden = true;
  formCard.append(form, createdBanner);

  // List card
  const listCard = el('section', 'pg-settings-card pg-settings-card-wide');
  const listHead = el('div', 'pg-invites-list-head');
  listHead.append(el('h2', '', t('已签发邀请码')));
  const refreshBtn = makeButton(t('刷新'), 'secondary small', () => load());
  listHead.append(refreshBtn);
  const listWrap = el('div', 'pg-invites-list');
  listWrap.id = 'invites-list';
  listWrap.append(el('p', 'muted', t('正在读取邀请码…')));
  listCard.append(listHead, listWrap);

  root.append(headCard, formCard, listCard);
  content.replaceChildren(root);

  function showCreated(code, invite) {
    const signupUrl = `${location.origin}/signup?invite=${encodeURIComponent(code)}`;
    const codeNode = el('code', 'pg-invite-code-plain', code);
    codeNode.id = 'invite-created-code';
    const row = el('div', 'pg-invite-created-row');
    row.append(
      codeNode,
      makeButton(t('复制邀请码'), 'primary small', () => copyText?.(code)),
      makeButton(t('复制注册链接'), 'secondary small', () => copyText?.(signupUrl)),
    );
    createdBanner.replaceChildren(
      el('strong', '', t('邀请码已生成（明文仅显示这一次，请立即保存）')),
      row,
      invite?.label ? el('p', 'muted', `${t('备注')}：${invite.label}`) : el('span', '', ''),
    );
    createdBanner.hidden = false;
  }

  function renderList(items) {
    if (!items.length) {
      listWrap.replaceChildren(el('p', 'muted', t('尚未签发任何邀请码。')));
      return;
    }
    const wrap = el('div', 'management-table-wrap manage-table-wrap');
    const table = el('table', 'management-table manage-table');
    const thead = el('thead');
    const hRow = el('tr');
    for (const col of [t('前缀'), t('备注'), t('已用 / 上限'), t('默认配额'), t('过期时间'), t('状态'), t('操作')]) {
      hRow.append(el('th', '', col));
    }
    thead.append(hRow);
    const tbody = el('tbody');

    for (const item of items) {
      const tr = el('tr');
      tr.dataset.inviteId = item.id;
      const meta = STATUS_META[item.status] || { label: item.status, tone: 'neutral' };
      const statusCell = el('td');
      statusCell.append(el('span', `pg-badge is-${meta.tone}`, t(meta.label)));

      const actionCell = el('td');
      if (item.status === 'active' || item.status === 'exhausted') {
        const revokeBtn = makeButton(t('吊销'), 'danger small', () => {
          openConfirmModal(ctx, {
            title: t('吊销邀请码'),
            message: `${t('确认吊销邀请码')} ${item.code_prefix}…？${t('吊销后将无法再用于新用户注册。')}`,
            confirmLabel: t('确认吊销'),
            cancelLabel: t('取消'),
            danger: true,
            onConfirm: async () => {
              await api(`/api/manage/invites/${encodeURIComponent(item.id)}`, { method: 'DELETE' });
              if (!active()) return;
              notify?.(t('邀请码已吊销'));
              await load();
            },
          });
        });
        revokeBtn.dataset.revokeInvite = item.id;
        actionCell.append(revokeBtn);
      } else {
        actionCell.append(el('span', 'muted', '—'));
      }

      tr.append(
        el('td', '', el('code', '', `${item.code_prefix}…`)),
        el('td', '', item.label || '—'),
        el('td', 'pg-tabular', `${item.uses_count} / ${item.max_uses}`),
        el('td', 'pg-tabular', item.default_quota_bytes ? bytes(item.default_quota_bytes) : t('站点默认')),
        el('td', 'pg-tabular', item.expires_at ? formatTime(item.expires_at, ctx) : t('永久')),
        statusCell,
        actionCell,
      );
      tbody.append(tr);
    }

    table.append(thead, tbody);
    wrap.append(table);
    listWrap.replaceChildren(wrap);
  }

  async function load() {
    if (!active()) return;
    try {
      const data = await api('/api/manage/invites', { signal: state.routeController?.signal });
      if (!active()) return;
      const mode = data?.registration_mode || 'open';
      const meta = MODE_META[mode] || { label: mode, tone: 'neutral' };
      modeBadge.className = `pg-badge is-${meta.tone}`;
      modeBadge.textContent = `${t('当前策略')}：${t(meta.label)}`;
      renderList(Array.isArray(data?.items) ? data.items : []);
    } catch (error) {
      if (!active() || error?.name === 'AbortError') return;
      listWrap.replaceChildren(el('div', 'error-box', error.message || t('无法读取邀请码列表')));
    }
  }

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (submitBtn.disabled || !active()) return;
    formErr.hidden = true;
    submitBtn.disabled = true;
    try {
      const maxUses = Number.parseInt(usesInput.value, 10);
      if (!Number.isInteger(maxUses) || maxUses < 1 || maxUses > 1000) {
        throw new Error(t('可用次数需为 1–1000 的整数'));
      }
      const payload = {
        label: labelInput.value.trim(),
        max_uses: maxUses,
      };
      if (expSelect.value && expSelect.value !== 'none') {
        payload.expires_in = expSelect.value;
      }
      const rawQuota = quotaInput.value.trim();
      if (rawQuota !== '') {
        const mb = Number.parseInt(rawQuota, 10);
        if (!Number.isInteger(mb) || mb < 1) {
          throw new Error(t('默认配额至少需要 1 MiB'));
        }
        payload.default_quota_bytes = mb * 1024 * 1024;
      }
      const created = await api('/api/manage/invites', { method: 'POST', body: payload });
      if (!active()) return;
      labelInput.value = '';
      usesInput.value = '1';
      expSelect.value = 'none';
      quotaInput.value = '';
      showCreated(created.code, created.invite);
      notify?.(t('邀请码已生成'));
      await load();
    } catch (error) {
      if (!active()) return;
      formErr.textContent = error.message || t('生成邀请码失败');
      formErr.hidden = false;
    } finally {
      submitBtn.disabled = false;
    }
  });

  await load();
}
