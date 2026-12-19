// Personal (/settings/storage) and Admin (/manage/storage) storage quota, analytics, and duplicate governance.
import { attachDirtySaveBar, openConfirmModal } from './settings-shell.js';

function createTable(ctx, headers) {
  const wrap = ctx.el('div', 'management-table-wrap manage-table-wrap');
  const table = ctx.el('table', 'management-table manage-table');
  const thead = ctx.el('thead');
  const tr = ctx.el('tr');
  for (const h of headers) tr.append(ctx.el('th', '', h));
  thead.append(tr);
  const tbody = ctx.el('tbody');
  table.append(thead, tbody);
  wrap.append(table);
  return { wrap, tbody };
}

function cell(ctx, content, className = '') {
  const td = ctx.el('td', className);
  td.append(content instanceof Node ? content : document.createTextNode(String(content ?? '')));
  return td;
}

function cardHead(ctx, title, subtitle = '') {
  const head = ctx.el('div', 'pg-settings-card-head');
  head.append(ctx.el('h2', '', title));
  if (subtitle) head.append(ctx.el('p', 'muted', subtitle));
  return head;
}

export function formatQuotaLabel(limitBytes, source, ctx) {
  const { t, bytes } = ctx;
  if (limitBytes === null || limitBytes === undefined) {
    return t('不限制');
  }
  const sourceLabel = source === 'user' ? t('个人配额') : source === 'site' ? t('站点默认') : '';
  return sourceLabel ? `${bytes(limitBytes)} · ${sourceLabel}` : bytes(limitBytes);
}

export function buildQuotaMeterNode(ctx, quota, { compact = false } = {}) {
  const { el, t, bytes } = ctx;
  const used = Number(quota?.used_bytes || 0);
  const limit = quota?.limit_bytes === null || quota?.limit_bytes === undefined ? null : Number(quota.limit_bytes);
  const pct = limit === null ? 0 : (limit === 0 ? 100 : Math.min(100, Math.round((used / limit) * 1000) / 10));

  const wrap = el('div', compact ? 'pg-quota-meter is-compact' : 'pg-quota-meter');
  const top = el('div', 'pg-quota-meter-head');
  const usedLabel = el('span', 'pg-tabular pg-quota-used', limit === null
    ? `${t('已用存储')}: ${bytes(used)}`
    : `${bytes(used)} / ${bytes(limit)}`);
  const metaLabel = el('span', 'muted pg-tabular pg-quota-meta', limit === null
    ? t('不限制配额')
    : `${pct}% · ${t('剩余')} ${bytes(Math.max(0, limit - used))}`);
  top.append(usedLabel, metaLabel);
  wrap.append(top);

  if (limit !== null) {
    const track = el('div', 'pg-quota-track');
    track.setAttribute('role', 'progressbar');
    track.setAttribute('aria-valuemin', '0');
    track.setAttribute('aria-valuemax', '100');
    track.setAttribute('aria-valuenow', String(Math.round(pct)));
    track.setAttribute('aria-label', t('存储空间占用比例'));
    const fill = el('div', 'pg-quota-fill');
    if (pct >= 95) fill.classList.add('is-danger');
    else if (pct >= 80) fill.classList.add('is-warn');
    fill.style.width = `${pct}%`;
    track.append(fill);
    wrap.append(track);
  }
  return wrap;
}

function buildDistributionCards(ctx, data, { showOwner = false } = {}) {
  const { el, t, bytes, routeLink } = ctx;
  const grid = el('div', 'pg-storage-breakdown-grid');

  const albumCard = el('section', 'pg-settings-card');
  albumCard.append(cardHead(ctx, t('按相册分布')));
  const byAlbum = Array.isArray(data.by_album) ? data.by_album : [];
  if (!byAlbum.length) {
    albumCard.append(el('p', 'muted', t('暂无活跃图片数据。')));
  } else {
    const tbl = createTable(ctx, [t('相册'), t('图片数'), t('占用体积')]);
    for (const row of byAlbum) {
      const tr = el('tr');
      const label = row.album_id
        ? routeLink(row.album_title || t('未命名相册'), '/album/' + encodeURIComponent(row.album_id))
        : el('span', 'muted', t('未归入相册'));
      tr.append(cell(ctx, label), cell(ctx, row.images, 'pg-tabular'), cell(ctx, bytes(row.bytes), 'pg-tabular'));
      tbl.tbody.append(tr);
    }
    albumCard.append(tbl.wrap);
  }

  const typeCard = el('section', 'pg-settings-card');
  typeCard.append(cardHead(ctx, t('按文件类型分布')));
  const byType = Array.isArray(data.by_type) ? data.by_type : [];
  if (!byType.length) {
    typeCard.append(el('p', 'muted', t('暂无活跃图片数据。')));
  } else {
    const tbl = createTable(ctx, [t('媒体类型'), t('图片数'), t('占用体积')]);
    for (const row of byType) {
      const tr = el('tr');
      tr.append(cell(ctx, row.mime, 'pg-mono'), cell(ctx, row.images, 'pg-tabular'), cell(ctx, bytes(row.bytes), 'pg-tabular'));
      tbl.tbody.append(tr);
    }
    typeCard.append(tbl.wrap);
  }

  const monthCard = el('section', 'pg-settings-card');
  monthCard.append(cardHead(ctx, t('按月份分布')));
  const byMonth = Array.isArray(data.by_month) ? data.by_month : [];
  if (!byMonth.length) {
    monthCard.append(el('p', 'muted', t('暂无活跃图片数据。')));
  } else {
    const tbl = createTable(ctx, [t('月份'), t('图片数'), t('占用体积')]);
    for (const row of byMonth) {
      const tr = el('tr');
      tr.append(cell(ctx, row.month, 'pg-tabular'), cell(ctx, row.images, 'pg-tabular'), cell(ctx, bytes(row.bytes), 'pg-tabular'));
      tbl.tbody.append(tr);
    }
    monthCard.append(tbl.wrap);
  }

  grid.append(albumCard, typeCard, monthCard);

  const largestCard = el('section', 'pg-settings-card pg-settings-card-wide');
  largestCard.append(cardHead(ctx, t('占用体积最大的文件'), t('仅统计仍在图库中的活跃原文件体积。')));
  const largest = Array.isArray(data.largest_files) ? data.largest_files : [];
  if (!largest.length) {
    largestCard.append(el('p', 'muted', t('暂无文件记录。')));
  } else {
    const headers = showOwner
      ? [t('文件'), t('所有者'), t('类型'), t('尺寸'), t('体积'), t('上传日期')]
      : [t('文件'), t('类型'), t('尺寸'), t('体积'), t('上传日期')];
    const tbl = createTable(ctx, headers);
    for (const file of largest) {
      const tr = el('tr');
      const link = routeLink(file.title || file.filename || file.id, '/image/' + encodeURIComponent(file.id));
      tr.append(cell(ctx, link));
      if (showOwner) tr.append(cell(ctx, file.username ? '@' + file.username : '—'));
      tr.append(
        cell(ctx, file.mime, 'pg-mono'),
        cell(ctx, `${file.width || 0}×${file.height || 0}`, 'pg-tabular'),
        cell(ctx, bytes(file.size), 'pg-tabular'),
        cell(ctx, ctx.dateText(file.created_at), 'pg-tabular'),
      );
      tbl.tbody.append(tr);
    }
    largestCard.append(tbl.wrap);
  }

  return [grid, largestCard];
}

export async function renderPersonalStorage(ctx, body, version) {
  const { state, api, el, t, bytes, routeLink, notify, makeButton } = ctx;
  const active = () => body.isConnected && state.routeVersion === version;
  body.replaceChildren(el('div', 'loading', t('正在读取存储空间统计…')));
  let data;
  try {
    data = await api('/api/account/storage', { signal: state.routeController?.signal });
  } catch (error) {
    if (!active() || error?.name === 'AbortError') return;
    const err = el('div', 'error-box', error?.message || t('无法读取存储空间统计。'));
    body.replaceChildren(el('section', 'pg-settings-card', err));
    return;
  }
  if (!active()) return;

  const quota = data.quota || {};
  const counts = data.counts || {};
  const overviewCard = el('section', 'pg-settings-card pg-settings-card-wide');
  overviewCard.append(cardHead(ctx, t('存储空间与配额'), t('查看个人已用容量、配额上限及回收站占用情况。')));
  overviewCard.append(buildQuotaMeterNode(ctx, quota));

  const statsGrid = el('dl', 'management-totals pg-storage-stats');
  const metrics = [
    [t('图库活跃原图'), `${Number(counts.active_images || 0)} ${t('张')} · ${bytes(quota.active_bytes || 0)}`],
    [t('回收站占用'), `${Number(counts.trash_images || 0)} ${t('张')} · ${bytes(quota.trash_bytes || 0)}`],
    [t('生效配额'), formatQuotaLabel(quota.limit_bytes, quota.source, ctx)],
    [t('相册数量'), String(Number(counts.albums || 0))],
  ];
  for (const [label, value] of metrics) {
    const tile = el('div', 'management-total-card');
    tile.append(el('dt', '', label), el('dd', 'pg-tabular', value));
    statsGrid.append(tile);
  }
  overviewCard.append(statsGrid);
  if (state.features.trash && Number(counts.trash_images || 0) > 0) {
    const trashRow = el('div', 'action-row');
    trashRow.append(routeLink(`${t('前往回收站清理')} (${bytes(quota.trash_bytes || 0)})`, '/trash', 'button secondary small'));
    overviewCard.append(trashRow);
  }

  const dupCard = el('section', 'pg-settings-card pg-settings-card-wide');
  dupCard.id = 'personal-dedupe-card';
  const dupGroups = Array.isArray(data.duplicate_groups) ? data.duplicate_groups : [];
  dupCard.append(cardHead(ctx, t('重复内容检测'), t('按文件指纹统计账号内完全相同的活跃副本，可安全合并并迁移封面、标签与分享关系。')));
  if (!dupGroups.length) {
    dupCard.append(el('p', 'muted', t('当前账号没有重复文件副本。')));
  } else {
    for (const group of dupGroups) {
      const box = el('article', 'pg-dedupe-group');
      const gHead = el('div', 'pg-dedupe-group-head');
      const gMeta = el('div', 'pg-dedupe-group-meta');
      gMeta.append(
        el('strong', 'pg-tabular', `${group.count} ${t('份重复副本')} · ${t('可释放')} ${bytes(group.reclaimable_bytes)}`),
        el('code', 'pg-mono muted', String(group.sha256 || '').slice(0, 12)),
      );

      let selectedKeepId = group.recommended_keep_id || group.items?.[0]?.id;
      const mergeBtn = makeButton(t('安全合并重复项'), 'danger small pg-self-dedupe-btn', async () => {
        await openConfirmModal(ctx, {
          title: t('确认安全合并重复文件'),
          message: `${t('将保留所选记录')}（${selectedKeepId}），${t('并将相册封面、标签与分享关系迁移到该记录，随后删除其余重复数据库记录。')}`,
          notice: t('若物理存储对象仍被站内其他图片或留存记录引用，将自动跳过物理删除以保证数据安全。'),
          confirmLabel: t('确认合并清理'),
          danger: true,
          onConfirm: async () => {
            const res = await api('/api/account/storage/dedupe', {
              method: 'POST',
              body: {
                sha256: group.sha256,
                keep_id: selectedKeepId,
              },
            });
            const d = res.dedupe || {};
            notify(`${t('已合并')} ${Number(d.removed_count || 0)} ${t('条重复记录')} · ${t('释放')} ${bytes(d.reclaimed_bytes || 0)}`);
            await renderPersonalStorage(ctx, body, version);
          },
        });
      });
      gHead.append(gMeta, mergeBtn);

      const list = el('ul', 'pg-dedupe-list pg-dedupe-selectable');
      const radioName = `self-dedupe-${String(group.sha256 || '').slice(0, 12)}`;
      for (const item of group.items || []) {
        const li = el('li', 'pg-dedupe-item');
        const label = el('label', 'pg-dedupe-radio-label');
        const radio = el('input');
        radio.type = 'radio';
        radio.name = radioName;
        radio.value = item.id;
        radio.checked = item.id === selectedKeepId;
        radio.addEventListener('change', () => {
          if (radio.checked) selectedKeepId = item.id;
        });
        label.append(
          radio,
          el('span', '', item.title || item.filename || item.id),
          el('span', 'muted pg-tabular', ` · ${bytes(item.size)} · ${ctx.dateText(item.created_at)}`),
        );
        li.append(label, routeLink(t('查看'), '/image/' + encodeURIComponent(item.id), 'button ghost small'));
        list.append(li);
      }
      box.append(gHead, list);
      dupCard.append(box);
    }
  }

  const nearDupCard = el('section', 'pg-settings-card pg-settings-card-wide');
  nearDupCard.id = 'near-duplicates-card';
  nearDupCard.append(
    cardHead(ctx, t('视觉相似 / 近重复'), t('基于 64 位感知哈希（dHash）检测缩放、轻修或转码后的近似副本，不含完全相同的重复文件。')),
    el('p', 'muted', t('正在检测视觉相似图片…'))
  );

  body.replaceChildren(overviewCard, ...buildDistributionCards(ctx, data, { showOwner: false }), dupCard, nearDupCard);
  mountNearDuplicatesCard(ctx, nearDupCard, '/api/account/storage/near-duplicates?threshold=8', {
    allowTrash: true,
    onChanged: () => renderPersonalStorage(ctx, body, version),
    isActive: active,
  });
}

async function mountNearDuplicatesCard(ctx, card, endpoint, { allowTrash = false, showOwner = false, onChanged = null, isActive = () => true } = {}) {
  const { el, t, api, bytes, routeLink, makeButton, notify, state } = ctx;
  try {
    const res = await api(endpoint, { signal: state.routeController?.signal });
    if (!isActive() || !card.isConnected) return;
    const groups = Array.isArray(res?.groups) ? res.groups : [];
    const head = cardHead(ctx, t('视觉相似 / 近重复'), t('基于 64 位感知哈希（dHash）检测缩放、轻修或转码后的近似副本，不含完全相同的重复文件。'));
    if (!groups.length) {
      card.replaceChildren(head, el('p', 'muted', t('未检测到视觉相似的近重复图片。')));
      return;
    }
    const nodes = [head];
    for (const group of groups) {
      const box = el('article', 'pg-dedupe-group pg-near-dup-group');
      const gHead = el('div', 'pg-dedupe-group-head');
      const gMeta = el('div', 'pg-dedupe-group-meta');
      if (showOwner && group.username) {
        gMeta.append(el('strong', '', `@${group.username}`));
      }
      gMeta.append(
        el('strong', 'pg-tabular', `${group.count} ${t('张相似图片')} · ${t('最高相似度')} ${Number(group.similarity || 0)}%`),
        el('span', 'badge pg-tabular', `d=${Number(group.min_distance || 0)}`),
        el('span', 'muted pg-tabular', `${t('可释放')} ${bytes(group.reclaimable_bytes || 0)}`)
      );
      gHead.append(gMeta);
      if (Array.isArray(group.items) && group.items.length >= 2) {
        const compareBtn = makeButton(t('拉帘对比'), 'secondary small pg-compare-dup-btn', async () => {
          try {
            const { openCompareViewer } = await import('./compare-viewer.js');
            openCompareViewer(ctx, {
              left: group.items[0],
              right: group.items[1],
              allowTrash: Boolean(allowTrash && (!group.user_id || group.user_id === state.user?.id)),
              onChanged,
            });
          } catch (error) {
            notify?.(error?.message || t('无法打开双图对比'), 'error');
          }
        });
        gHead.append(compareBtn);
      }

      const list = el('div', 'pg-near-dup-grid');
      for (const item of group.items || []) {
        const tile = el('div', 'pg-near-dup-item');
        const thumbLink = routeLink('', '/image/' + encodeURIComponent(item.id), 'pg-near-dup-thumb');
        const img = el('img');
        img.src = item.thumb_url;
        img.alt = item.title || item.filename || item.id;
        img.loading = 'lazy';
        img.decoding = 'async';
        thumbLink.append(img);

        const info = el('div', 'pg-near-dup-info');
        info.append(
          el('span', 'pg-near-dup-title', item.title || item.filename || item.id),
          el('span', 'muted pg-tabular', `${item.width || 0}×${item.height || 0} · ${bytes(item.size || 0)}`)
        );
        const actions = el('div', 'pg-near-dup-actions');
        actions.append(routeLink(t('查看对比'), '/image/' + encodeURIComponent(item.id), 'button ghost small'));
        if (allowTrash && item.id !== group.recommended_keep_id) {
          const trashBtn = makeButton(t('移入回收站'), 'danger small', async () => {
            await openConfirmModal(ctx, {
              title: t('确认移入回收站'),
              message: `${t('确定将')} “${item.title || item.filename || item.id}” ${t('移入回收站吗？')}`,
              confirmLabel: t('移入回收站'),
              danger: true,
              onConfirm: async () => {
                await api(`/api/images/${encodeURIComponent(item.id)}`, { method: 'DELETE', body: {} });
                notify(t('已移入回收站'));
                if (typeof onChanged === 'function') await onChanged();
              },
            });
          });
          actions.append(trashBtn);
        }
        tile.append(thumbLink, info, actions);
        list.append(tile);
      }
      box.append(gHead, list);
      nodes.push(box);
    }
    card.replaceChildren(...nodes);
  } catch (error) {
    if (!isActive() || !card.isConnected || error?.name === 'AbortError') return;
    card.replaceChildren(
      cardHead(ctx, t('视觉相似 / 近重复')),
      el('p', 'muted', error?.message || t('暂无法加载视觉相似检测结果。'))
    );
  }
}

export async function renderAdminStorage(ctx, content, version) {
  const { state, api, el, t, bytes, notify, routeLink, makeButton } = ctx;
  const active = () => content.isConnected && state.routeVersion === version && state.user?.role === 'admin';
  content.replaceChildren(el('div', 'loading', t('正在读取全站存储分析…')));

  async function load() {
    let storageRes;
    let settingsRes;
    try {
      [storageRes, settingsRes] = await Promise.all([
        api('/api/manage/storage', { signal: state.routeController?.signal }),
        api('/api/manage/settings', { signal: state.routeController?.signal }),
      ]);
    } catch (error) {
      if (!active() || error?.name === 'AbortError') return;
      const err = el('div', 'error-box', error?.message || t('无法读取全站存储统计。'));
      content.replaceChildren(el('section', 'pg-settings-card pg-settings-card-wide', err));
      return;
    }
    if (!active()) return;

    const storageStatus = storageRes.storage || {};
    const analytics = storageRes.analytics || {};
    const summary = analytics.summary || {};
    const settings = settingsRes.settings || {};
    const nodes = [];

    // 1. Site Overview + Profile Diagnostics
    const summaryCard = el('section', 'pg-settings-card pg-settings-card-wide');
    summaryCard.append(cardHead(ctx, t('全站存储概览'), t('统计原文件体积与存储驱动引用状态，不包含访问密钥或敏感路径。')));
    const totalsList = el('dl', 'management-totals');
    const summaryItems = [
      [t('活跃图片'), `${Number(summary.active_images || 0)} · ${bytes(summary.active_bytes || 0)}`],
      [t('回收站占用'), `${Number(summary.trash_images || 0)} · ${bytes(summary.trash_bytes || 0)}`],
      [t('可清理重复空间'), `${Number(summary.duplicate_groups_count || 0)} ${t('组')} · ${bytes(summary.reclaimable_bytes || 0)}`],
      [t('待处理存储清理'), String(Number(storageStatus.pending_cleanup || 0))],
    ];
    for (const [label, value] of summaryItems) {
      const tile = el('div', 'management-total-card');
      tile.append(el('dt', '', label), el('dd', 'pg-tabular', value));
      totalsList.append(tile);
    }
    summaryCard.append(totalsList);

    const profileTable = createTable(ctx, [t('存储配置'), t('驱动类型'), t('配置状态'), t('图片引用数')]);
    for (const profile of storageStatus.profiles || []) {
      const tr = el('tr');
      const label = String(profile.profile || '—') + (profile.active ? ` (${t('当前上传')})` : '');
      const statusText = profile.configured
        ? (profile.profile_match === false ? t('历史引用不匹配') : t('可用'))
        : t('配置不可用');
      tr.append(
        cell(ctx, label),
        cell(ctx, profile.driver || '—', 'pg-mono'),
        cell(ctx, statusText),
        cell(ctx, Number(profile.pinned_images || 0), 'pg-tabular'),
      );
      profileTable.tbody.append(tr);
    }
    summaryCard.append(profileTable.wrap);
    if (!storageStatus.local_filesystem_ready) {
      summaryCard.append(el('p', 'error-box', t('本地运行目录暂不可用，请检查服务器目录权限。')));
    }
    nodes.push(summaryCard);

    // 2. Site Policy: Default Quota & Trash Retention
    const policyCard = el('section', 'pg-settings-card');
    policyCard.append(cardHead(ctx, t('配额与回收站策略'), t('设置新用户的全站默认存储配额与软删除回收站保留天数。')));
    const policyForm = el('form', 'account-settings-form');
    policyForm.id = 'manage-storage-policy-form';

    const grid = el('div', 'form-grid');
    const retentionField = el('div', 'field');
    const retentionLabel = el('label', '', t('回收站保留天数（1–3650）'));
    retentionLabel.htmlFor = 'manage-trash-retention-days';
    const retentionInput = el('input');
    retentionInput.type = 'number';
    retentionInput.id = 'manage-trash-retention-days';
    retentionInput.name = 'trash_retention_days';
    retentionInput.min = '1';
    retentionInput.max = '3650';
    retentionInput.step = '1';
    retentionInput.required = true;
    retentionInput.value = String(settings.trash_retention_days ?? 30);
    retentionField.append(retentionLabel, retentionInput);

    const quotaField = el('div', 'field');
    const currentDefaultQuota = settings.default_quota_bytes;
    const hasQuotaLimit = typeof currentDefaultQuota === 'number' && currentDefaultQuota >= 0;
    const quotaLimitCheckWrap = el('label', 'settings-checkbox check-option');
    const quotaLimitCheck = el('input');
    quotaLimitCheck.type = 'checkbox';
    quotaLimitCheck.id = 'manage-default-quota-enabled';
    quotaLimitCheck.checked = hasQuotaLimit;
    quotaLimitCheckWrap.append(quotaLimitCheck, el('span', '', t('启用全站默认用户配额')));

    const quotaMibLabel = el('label', '', t('全站默认配额（MiB）'));
    quotaMibLabel.htmlFor = 'manage-default-quota-mib';
    const quotaMibInput = el('input');
    quotaMibInput.type = 'number';
    quotaMibInput.id = 'manage-default-quota-mib';
    quotaMibInput.name = 'default_quota_mib';
    quotaMibInput.min = '0';
    quotaMibInput.step = '1';
    quotaMibInput.value = hasQuotaLimit ? String(Math.round((currentDefaultQuota / 1048576) * 100) / 100) : '512';
    quotaMibInput.disabled = !quotaLimitCheck.checked;
    quotaLimitCheck.addEventListener('change', () => {
      quotaMibInput.disabled = !quotaLimitCheck.checked;
    });
    quotaField.append(quotaLimitCheckWrap, quotaMibLabel, quotaMibInput, el('small', 'muted', t('关闭开关时表示默认不限制单用户总容量；仍可在用户列表中单独设定。')));

    grid.append(retentionField, quotaField);
    const errBox = el('div', 'error-box');
    errBox.dataset.error = '';
    errBox.hidden = true;
    const saveBtn = el('button', 'button primary', t('保存存储策略'));
    saveBtn.type = 'submit';
    policyForm.append(grid, errBox, saveBtn);

    const dirtyBar = attachDirtySaveBar(policyForm, {
      ctx,
      label: t('保存存储策略'),
      cleanText: t('存储策略已保存'),
      existingSubmit: saveBtn,
    });

    policyForm.addEventListener('submit', async (event) => {
      event.preventDefault();
      if (!active() || policyForm.dataset.busy === '1') return;
      errBox.hidden = true;
      const days = Number(retentionInput.value);
      if (!Number.isInteger(days) || days < 1 || days > 3650) {
        errBox.hidden = false;
        errBox.textContent = t('回收站保留天数需为 1–3650 之间的整数。');
        return;
      }
      let quotaBytes = null;
      if (quotaLimitCheck.checked) {
        const mib = Number(quotaMibInput.value);
        if (!Number.isFinite(mib) || mib < 0) {
          errBox.hidden = false;
          errBox.textContent = t('默认配额必须为非负数字（MiB）。');
          return;
        }
        quotaBytes = Math.round(mib * 1048576);
      }
      policyForm.dataset.busy = '1';
      dirtyBar?.setBusy(true);
      try {
        await api('/api/manage/settings', {
          method: 'PATCH',
          body: {
            trash_retention_days: days,
            default_quota_bytes: quotaBytes,
          },
        });
        if (!active()) return;
        dirtyBar?.markClean(true);
        notify(t('存储策略已保存'));
        await load();
      } catch (error) {
        if (active()) {
          errBox.hidden = false;
          errBox.textContent = error?.message || t('保存存储策略失败');
        }
      } finally {
        delete policyForm.dataset.busy;
        dirtyBar?.setBusy(false);
        dirtyBar?.refresh();
      }
    });
    policyCard.append(policyForm);
    nodes.push(policyCard);

    // 3. Top Users Usage Table
    const usersCard = el('section', 'pg-settings-card pg-settings-card-wide');
    usersCard.append(cardHead(ctx, t('用户存储占用排行'), t('点击操作可在用户管理中单独调整用户配额上限。')));
    const topUsers = Array.isArray(analytics.top_users) ? analytics.top_users : [];
    if (!topUsers.length) {
      usersCard.append(el('p', 'muted', t('暂无用户存储记录。')));
    } else {
      const tbl = createTable(ctx, [t('用户'), t('活跃 / 回收站'), t('已用空间'), t('生效配额'), t('管理')]);
      for (const uRow of topUsers) {
        const tr = el('tr');
        const userCell = el('span', '', `${uRow.display_name || uRow.username} (@${uRow.username})`);
        const countsText = `${uRow.active_images} / ${uRow.trash_images}`;
        const quotaText = formatQuotaLabel(uRow.effective_quota_bytes, uRow.quota_source, ctx);
        const manageLink = routeLink(t('调整配额'), '/manage/users?q=' + encodeURIComponent(uRow.username), 'button secondary small');
        tr.append(
          cell(ctx, userCell),
          cell(ctx, countsText, 'pg-tabular'),
          cell(ctx, bytes(uRow.used_bytes), 'pg-tabular'),
          cell(ctx, quotaText, 'pg-tabular'),
          cell(ctx, manageLink),
        );
        tbl.tbody.append(tr);
      }
      usersCard.append(tbl.wrap);
    }
    nodes.push(usersCard);

    // 4. Duplicate Governance & Safe Merge
    const dedupeCard = el('section', 'pg-settings-card pg-settings-card-wide');
    dedupeCard.append(cardHead(ctx, t('重复文件治理'), t('合并同一账号下指纹相同的重复记录：迁移相册封面、标签和外链到保留记录，仅当没有其他记录引用时才清理物理文件。')));
    const dupGroups = Array.isArray(analytics.duplicate_groups) ? analytics.duplicate_groups : [];
    if (!dupGroups.length) {
      dedupeCard.append(el('p', 'muted', t('全站暂无需要治理的同用户重复文件组。')));
    } else {
      for (const group of dupGroups) {
        const groupBox = el('article', 'pg-dedupe-group pg-dedupe-admin-group');
        const gHead = el('div', 'pg-dedupe-group-head');
        const gTitle = el('div', 'pg-dedupe-group-meta');
        gTitle.append(
          el('strong', '', `@${group.username || group.user_id}`),
          el('span', 'muted pg-tabular', ` · ${group.count} ${t('份')} · ${t('可释放')} ${bytes(group.reclaimable_bytes)}`),
          el('code', 'pg-mono muted', String(group.sha256 || '').slice(0, 14)),
        );

        let selectedKeepId = group.recommended_keep_id || group.items?.[0]?.id;
        const mergeBtn = makeButton(t('安全合并清理'), 'danger small', async () => {
          await openConfirmModal(ctx, {
            title: t('确认安全合并重复文件'),
            message: `${t('将保留所选记录')}（${selectedKeepId}），${t('并将相册封面、标签与分享关系迁移到该记录，随后删除其余重复数据库记录。')}`,
            notice: t('若物理存储对象仍被站内其他图片或留存记录引用，将自动跳过物理删除以保证数据安全。'),
            confirmLabel: t('确认合并清理'),
            danger: true,
            onConfirm: async () => {
              const res = await api('/api/manage/storage/dedupe', {
                method: 'POST',
                body: {
                  user_id: group.user_id,
                  sha256: group.sha256,
                  keep_id: selectedKeepId,
                },
              });
              const d = res.dedupe || {};
              notify(`${t('已合并')} ${Number(d.removed_count || 0)} ${t('条重复记录')} · ${t('释放')} ${bytes(d.reclaimed_bytes || 0)}`);
              await load();
            },
          });
        });
        gHead.append(gTitle, mergeBtn);

        const radioList = el('ul', 'pg-dedupe-list pg-dedupe-selectable');
        const radioName = `dedupe-${group.user_id}-${group.sha256.slice(0, 8)}`;
        for (const item of group.items || []) {
          const li = el('li', 'pg-dedupe-item');
          const label = el('label', 'pg-dedupe-radio-label');
          const radio = el('input');
          radio.type = 'radio';
          radio.name = radioName;
          radio.value = item.id;
          radio.checked = item.id === selectedKeepId;
          radio.addEventListener('change', () => {
            if (radio.checked) selectedKeepId = item.id;
          });
          const itemTitle = el('span', '', item.title || item.filename || item.id);
          const itemMeta = el('span', 'muted pg-tabular', ` · ${item.album_title || t('未归入相册')} · ${bytes(item.size)} · ${ctx.dateText(item.created_at)}`);
          label.append(radio, itemTitle, itemMeta);
          li.append(label, routeLink(t('查看'), '/image/' + encodeURIComponent(item.id), 'button ghost small'));
          radioList.append(li);
        }

        groupBox.append(gHead, radioList);
        dedupeCard.append(groupBox);
      }
    }
    nodes.push(dedupeCard);

    const nearDupCard = el('section', 'pg-settings-card pg-settings-card-wide');
    nearDupCard.id = 'near-duplicates-card';
    nearDupCard.append(
      cardHead(ctx, t('视觉相似 / 近重复'), t('基于 64 位感知哈希（dHash）检测缩放、轻修或转码后的近似副本，不含完全相同的重复文件。')),
      el('p', 'muted', t('正在检测视觉相似图片…'))
    );
    nodes.push(nearDupCard);

    // 5. Breakdown & Top Files
    nodes.push(...buildDistributionCards(ctx, analytics, { showOwner: true }));

    content.replaceChildren(...nodes);
    mountNearDuplicatesCard(ctx, nearDupCard, '/api/manage/storage/near-duplicates?threshold=8', {
      allowTrash: false,
      showOwner: true,
      isActive: active,
    });
  }

  await load();
}
