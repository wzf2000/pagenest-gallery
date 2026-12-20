// Site-wide Security & Governance Audit Log panel (/manage/audit).
const ACTION_LABELS = {
  'image.trash': '移入回收站',
  'image.delete': '彻底删除图片',
  'image.bulk_trash': '批量移入回收站',
  'image.bulk_delete': '批量彻底删除',
  'image.bulk_tags': '批量修改标签',
  'image.bulk_category': '批量设置分类',
  'image.bulk_sensitive': '批量标记敏感内容',
  'image.bulk_ai_analyze': '批量入队 AI 分析',
  'account.storage.dedupe': '个人自助去重',
  'image.restore': '从回收站还原',
  'image.purge': '手动彻底清理',
  'image.expiry_purge': '过期自动清理',
  'trash.empty': '清空回收站',
  'moderation.approve': '审核通过',
  'moderation.reject': '审核拒绝',
  'settings.update': '更新站点设置',
  'user.update': '修改用户状态',
  'user.role_change': '变更用户角色',
  'user.disable': '停用账号',
  'user.enable': '启用账号',
  'user.quota_update': '调整用户配额',
  'api_key.create': '创建 API 密钥',
  'api_key.revoke': '撤销 API 密钥',
  'auth.password_change': '修改登录密码',
  'ip_ban.create': '添加 IP 封禁',
  'ip_ban.delete': '解除 IP 封禁',
  'page.create': '创建自定义页面',
  'page.update': '更新自定义页面',
  'page.delete': '删除自定义页面',
  'storage.dedupe': '重复文件安全合并',
  'share.create': '创建分享链接',
  'share.update': '更新分享链接',
  'share.revoke': '撤销分享链接',
  'share.restore': '恢复分享链接',
  'share.delete': '删除分享链接',
  'webhook.create': '创建 Webhook',
  'webhook.update': '更新 Webhook',
  'webhook.delete': '删除 Webhook',
  'webhook.test': '测试发送 Webhook',
  'webhook.retry': '重试 Webhook 投递',
  'diagnostics.check': '系统完整性与统计自检',
  'diagnostics.retry_queue': '批量重试失败队列任务',
  'diagnostics.backup': '下载数据库在线热备',
  'tag.merge': '合并标签',
  'tag.prune_unused': '清理未使用标签',
};

function actionTone(action) {
  if (/delete|purge|empty|disable|ban\.create|reject|revoke/.test(action)) return 'is-danger';
  if (/restore|approve|enable|create|dedupe/.test(action)) return 'is-success';
  return 'is-neutral';
}

function formatDetailValue(value) {
  if (Array.isArray(value)) {
    return value.length > 4 ? `${value.slice(0, 3).join(', ')} (+${value.length - 3})` : value.join(', ');
  }
  if (value && typeof value === 'object') {
    return Object.entries(value).map(([k, v]) => `${k}=${String(v)}`).join(', ');
  }
  return String(value ?? '');
}

export async function renderAuditAdmin(ctx, content, version) {
  const { state, api, el, t, makeButton, notify } = ctx;
  const active = () => content.isConnected && state.routeVersion === version && state.user?.role === 'admin';

  const params = new URLSearchParams(location.search);
  let page = Math.max(1, Number(params.get('page')) || 1);
  let action = (params.get('action') || '').trim();
  let actor = (params.get('actor') || '').trim();
  let query = (params.get('q') || '').trim();

  async function load() {
    if (!active()) return;
    content.setAttribute('aria-busy', 'true');
    if (!content.childElementCount) {
      content.replaceChildren(el('div', 'loading', t('正在读取审计日志…')));
    }
    try {
      const qs = new URLSearchParams({ page: String(page), per_page: '30' });
      if (action) qs.set('action', action);
      if (actor) qs.set('actor', actor);
      if (query) qs.set('q', query);
      const result = await api('/api/manage/audit?' + qs.toString(), { signal: state.routeController?.signal });
      if (!active()) return;
      renderTable(result);
    } catch (error) {
      if (!active() || error?.name === 'AbortError') return;
      const err = el('div', 'error-box', error?.message || t('无法读取审计日志。'));
      err.setAttribute('role', 'alert');
      content.replaceChildren(el('section', 'pg-settings-card pg-settings-card-wide', err));
    } finally {
      content.removeAttribute('aria-busy');
    }
  }

  function renderTable(data) {
    const card = el('section', 'pg-settings-card pg-settings-card-wide');
    const head = el('div', 'pg-settings-card-head');
    head.append(
      el('h2', '', `${t('操作审计日志')} (${Number(data.total || 0)})`),
      el('p', 'muted', t('记录删除与回收站清理、内容审核、用户状态与配额修改、API 密钥和封禁操作。')),
    );
    card.append(head);

    const filterForm = el('form', 'management-filters pg-audit-filters');
    const actionSelect = el('select');
    actionSelect.name = 'action';
    actionSelect.setAttribute('aria-label', t('筛选动作类型'));
    const allOpt = el('option', '', t('全部动作'));
    allOpt.value = '';
    actionSelect.append(allOpt);
    for (const act of data.actions || []) {
      const label = ACTION_LABELS[act] ? `${t(ACTION_LABELS[act])} (${act})` : act;
      const opt = el('option', '', label);
      opt.value = act;
      actionSelect.append(opt);
    }
    actionSelect.value = action;

    const actorInput = el('input');
    actorInput.type = 'search';
    actorInput.name = 'actor';
    actorInput.value = actor;
    actorInput.placeholder = t('操作者用户名或 ID');
    actorInput.setAttribute('aria-label', t('筛选操作者'));

    const qInput = el('input');
    qInput.type = 'search';
    qInput.name = 'q';
    qInput.value = query;
    qInput.placeholder = t('搜索目标 ID、IP 或详情');
    qInput.setAttribute('aria-label', t('搜索审计关键词'));

    const applyBtn = el('button', 'button secondary', t('筛选'));
    applyBtn.type = 'submit';
    filterForm.append(actionSelect, actorInput, qInput, applyBtn);
    if (action || actor || query) {
      filterForm.append(makeButton(t('重置'), 'ghost small', () => {
        action = '';
        actor = '';
        query = '';
        page = 1;
        void load();
      }));
    }

    const exportAudit = async (format, button) => {
      if (button.disabled) return;
      button.disabled = true;
      try {
        const qs = new URLSearchParams({ format });
        if (action) qs.set('action', action);
        if (actor) qs.set('actor', actor);
        if (query) qs.set('q', query);
        const response = await fetch('/api/manage/audit/export?' + qs.toString(), {
          credentials: 'same-origin',
          headers: { Accept: format === 'csv' ? 'text/csv, application/json' : 'application/json' },
        });
        if (!response.ok) {
          const errJson = await response.json().catch(() => null);
          throw new Error(errJson?.error?.message || `${t('导出审计日志失败')} (${response.status})`);
        }
        const disposition = response.headers.get('Content-Disposition') || '';
        const match = disposition.match(/filename="([^"]+)"/i);
        const filename = match ? match[1] : `pagenest-audit.${format}`;
        const blob = await response.blob();
        const objectUrl = URL.createObjectURL(blob);
        const anchor = el('a');
        anchor.href = objectUrl;
        anchor.download = filename;
        anchor.hidden = true;
        document.body.append(anchor);
        anchor.click();
        anchor.remove();
        setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
        notify?.(`${t('审计日志已导出')} (${format.toUpperCase()})`);
      } catch (error) {
        notify?.(error?.message || t('导出审计日志失败'), 'error');
      } finally {
        button.disabled = false;
      }
    };
    const exportCsvBtn = makeButton(t('导出 CSV'), 'secondary small', () => exportAudit('csv', exportCsvBtn));
    exportCsvBtn.id = 'audit-export-csv-btn';
    const exportJsonBtn = makeButton(t('导出 JSON'), 'secondary small', () => exportAudit('json', exportJsonBtn));
    exportJsonBtn.id = 'audit-export-json-btn';
    const exportActions = el('div', 'pg-audit-export-actions');
    exportActions.append(exportCsvBtn, exportJsonBtn);
    filterForm.append(exportActions);
    filterForm.addEventListener('submit', (event) => {
      event.preventDefault();
      action = actionSelect.value.trim();
      actor = actorInput.value.trim();
      query = qInput.value.trim();
      page = 1;
      void load();
    });
    card.append(filterForm);

    const items = Array.isArray(data.items) ? data.items : [];
    if (!items.length) {
      card.append(el('p', 'empty-state', t('没有符合条件的审计日志记录。')));
      content.replaceChildren(card);
      return;
    }

    const wrap = el('div', 'management-table-wrap manage-table-wrap');
    const table = el('table', 'management-table manage-table pg-audit-table');
    const thead = el('thead');
    const headRow = el('tr');
    for (const h of [t('时间'), t('操作者'), t('动作'), t('目标'), t('来源 IP'), t('关键详情')]) {
      headRow.append(el('th', '', h));
    }
    thead.append(headRow);
    const tbody = el('tbody');

    for (const row of items) {
      const tr = el('tr');
      const timeCell = el('td', 'pg-tabular');
      const parsed = new Date(row.created_at);
      timeCell.textContent = Number.isNaN(parsed.getTime()) ? String(row.created_at || '') : parsed.toLocaleString();

      const actorCell = el('td', '');
      actorCell.textContent = row.actor_label || row.actor_id || 'system';

      const actionCell = el('td', '');
      const badge = el('span', `pg-audit-badge ${actionTone(row.action || '')}`);
      badge.textContent = ACTION_LABELS[row.action] ? t(ACTION_LABELS[row.action]) : (row.action || '—');
      const code = el('div', 'muted pg-mono pg-audit-code', row.action || '');
      actionCell.append(badge, code);

      const targetCell = el('td', 'pg-mono');
      targetCell.textContent = row.target_type
        ? (row.target_id ? `${row.target_type}:${row.target_id}` : row.target_type)
        : (row.target_id || '—');

      const ipCell = el('td', 'pg-mono');
      ipCell.textContent = row.ip || '—';

      const detailCell = el('td', 'pg-audit-detail-cell');
      const detailEntries = Object.entries(row.detail || {});
      if (!detailEntries.length) {
        detailCell.append(el('span', 'muted', '—'));
      } else {
        const list = el('div', 'pg-audit-detail-pills');
        for (const [k, v] of detailEntries.slice(0, 6)) {
          const pill = el('span', 'pg-audit-detail-pill pg-tabular', `${k}: ${formatDetailValue(v)}`);
          list.append(pill);
        }
        detailCell.append(list);
      }

      tr.append(timeCell, actorCell, actionCell, targetCell, ipCell, detailCell);
      tbody.append(tr);
    }
    table.append(thead, tbody);
    wrap.append(table);
    card.append(wrap);

    if (data.pages > 1) {
      const pager = el('nav', 'listing-pager');
      pager.setAttribute('aria-label', t('审计日志分页'));
      const prev = makeButton(t('上一页'), 'secondary small', () => {
        page = Math.max(1, page - 1);
        void load();
      });
      prev.disabled = Number(data.page) <= 1;
      const next = makeButton(t('下一页'), 'secondary small', () => {
        page = Number(data.page) + 1;
        void load();
      });
      next.disabled = Number(data.page) >= Number(data.pages);
      pager.append(prev, el('span', 'muted pg-tabular', `${data.page} / ${data.pages}`), next);
      card.append(pager);
    }

    content.replaceChildren(card);
  }

  await load();
}
