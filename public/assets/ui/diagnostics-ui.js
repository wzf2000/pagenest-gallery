// Admin System Health & Queue Diagnostics console (/manage/diagnostics).

const QUEUE_META = [
  ['storage_cleanup', '对象清理队列', '待删除的孤立本地或云端媒体对象'],
  ['webhook_deliveries', 'Webhook 投递队列', '异步出站事件通知任务'],
  ['ai_jobs', 'AI 识图与 OCR 队列', '后台视觉描述、标签与文字识别任务'],
  ['account_mail_outbox', '账号邮件发件箱', '加密暂存的验证与密码重置邮件'],
  ['upload_jobs', '分片上传暂存任务', '未过期的断点续传会话'],
];

function cardHead(el, title, subtitle = '') {
  const head = el('div', 'pg-settings-card-head');
  head.append(el('h2', '', title));
  if (subtitle) head.append(el('p', 'muted', subtitle));
  return head;
}

function statusBadge(el, label, tone = 'neutral') {
  return el('span', `pg-diag-badge is-${tone}`, label);
}

function formatTimestamp(value, t) {
  if (!value) return '—';
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return String(value);
  return parsed.toLocaleString();
}

export async function renderDiagnosticsAdmin(ctx, content, version) {
  const { state, api, el, t, bytes, makeButton, routeLink, notify } = ctx;
  const active = () => content.isConnected && state.routeVersion === version && state.user?.role === 'admin';

  let lastCheck = null;
  let checking = false;
  let backingUp = false;
  const RETRYABLE_QUEUES = new Set(['storage_cleanup', 'webhook_deliveries', 'ai_jobs']);

  async function load() {
    if (!active()) return;
    content.setAttribute('aria-busy', 'true');
    if (!content.childElementCount) {
      content.replaceChildren(el('div', 'loading', t('正在读取系统诊断数据…')));
    }
    try {
      const data = await api('/api/manage/diagnostics', {
        cache: false,
        signal: state.routeController?.signal,
      });
      if (!active()) return;
      render(data);
    } catch (error) {
      if (!active() || error?.name === 'AbortError') return;
      const err = el('div', 'error-box', error?.message || t('无法读取系统诊断信息。'));
      err.setAttribute('role', 'alert');
      content.replaceChildren(el('section', 'pg-settings-card pg-settings-card-wide', err));
    } finally {
      content.removeAttribute('aria-busy');
    }
  }

  function renderCheckResult(container) {
    container.replaceChildren();
    if (!lastCheck) {
      container.hidden = true;
      return;
    }
    container.hidden = false;
    const integrityOk = Boolean(lastCheck.integrity_ok && lastCheck.quick_check === 'ok');
    const stats = lastCheck.stats || {};
    const needsRebuild = Boolean(stats.needs_rebuild);
    const mismatched = Array.isArray(stats.mismatched_fields) ? stats.mismatched_fields : [];

    container.className = `pg-diag-check-result${integrityOk && !needsRebuild ? ' is-ok' : ' is-warn'}`;

    const head = el('div', 'pg-diag-check-head');
    const summaryText = `quick_check: ${String(lastCheck.quick_check || 'unknown')}`;
    head.append(
      statusBadge(el, summaryText, integrityOk ? 'ok' : 'danger'),
      el('span', 'muted pg-tabular', `${t('检查耗时')} ${Number(lastCheck.duration_ms || 0).toFixed(2)} ms`),
      el('span', 'muted pg-tabular', formatTimestamp(lastCheck.checked_at, t)),
    );
    container.append(head);

    if (!integrityOk && Array.isArray(lastCheck.issues) && lastCheck.issues.length) {
      const list = el('ul', 'pg-diag-issue-list');
      for (const issue of lastCheck.issues) list.append(el('li', 'pg-mono', String(issue)));
      container.append(list);
    }

    const statsLine = el('div', 'pg-diag-stats-line');
    if (needsRebuild) {
      statsLine.append(
        statusBadge(el, t('统计快照待重建'), 'warn'),
        el('span', 'muted', mismatched.length
          ? `${t('漂移字段')}：${mismatched.join(', ')}`
          : t('尚未生成或已过期的统计快照。')),
        routeLink(t('前往存储治理重建'), '/manage/storage', 'button secondary small'),
      );
    } else {
      statsLine.append(
        statusBadge(el, t('统计快照一致'), 'ok'),
        el('span', 'muted pg-tabular', `${t('活跃图片')} ${Number(stats.totals?.images || 0)} · ${t('用户')} ${Number(stats.totals?.users || 0)} · ${t('相册')} ${Number(stats.totals?.albums || 0)}`),
      );
    }
    container.append(statsLine);
  }

  function render(data) {
    const runtime = data?.runtime || {};
    const caps = data?.capabilities || {};
    const storage = data?.storage || {};
    const queues = data?.queues || {};

    const root = el('div', 'pg-diag-page');

    // Header & Actions
    const headerCard = el('section', 'pg-settings-card pg-settings-card-wide');
    const headRow = el('div', 'pg-diag-header-row');
    headRow.append(cardHead(
      el,
      t('系统健康与队列诊断'),
      t('实时查看 PHP 运行环境、媒体编解码能力、SQLite 与磁盘空间及异步队列积压（不暴露物理路径）。'),
    ));

    const actions = el('div', 'action-row pg-diag-actions');
    const refreshBtn = makeButton(t('刷新状态'), 'secondary small', () => {
      if (!checking) void load();
    });
    refreshBtn.id = 'diagnostics-refresh-btn';

    const checkBtn = makeButton(
      checking ? t('正在自检…') : t('运行完整性与统计自检'),
      'primary small',
      async () => {
        if (checking || !active()) return;
        checking = true;
        checkBtn.disabled = true;
        refreshBtn.disabled = true;
        checkBtn.textContent = t('正在自检…');
        try {
          lastCheck = await api('/api/manage/diagnostics/check', {
            method: 'POST',
            body: {},
            signal: state.routeController?.signal,
          });
          if (!active()) return;
          renderCheckResult(checkResultBox);
          notify(lastCheck.integrity_ok ? t('完整性与统计自检完成：正常') : t('自检发现异常，请查看详情'), lastCheck.integrity_ok ? 'info' : 'error');
        } catch (error) {
          if (!active() || error?.name === 'AbortError') return;
          notify(error?.message || t('运行自检失败'), 'error');
        } finally {
          checking = false;
          if (active()) {
            checkBtn.disabled = false;
            refreshBtn.disabled = false;
            checkBtn.textContent = t('运行完整性与统计自检');
          }
        }
      },
    );
    checkBtn.id = 'diagnostics-run-check-btn';
    checkBtn.disabled = checking;

    const backupBtn = makeButton(
      backingUp ? t('正在生成热备…') : t('下载数据库热备（SQLite）'),
      'secondary small',
      async () => {
        if (backingUp || !active()) return;
        backingUp = true;
        backupBtn.disabled = true;
        backupBtn.textContent = t('正在生成热备…');
        try {
          const response = await fetch('/api/manage/diagnostics/backup', {
            method: 'POST',
            credentials: 'same-origin',
            headers: {
              'X-CSRF-Token': state.csrf || '',
              Accept: 'application/vnd.sqlite3, application/json',
            },
          });
          if (!response.ok) {
            const errJson = await response.json().catch(() => null);
            throw new Error(errJson?.error?.message || `${t('下载热备失败')} (${response.status})`);
          }
          const disposition = response.headers.get('Content-Disposition') || '';
          const match = disposition.match(/filename="([^"]+)"/i);
          const filename = match ? match[1] : 'pagenest-backup.sqlite';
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
          if (active()) notify(t('数据库热备已开始下载'));
        } catch (error) {
          if (active()) notify(error?.message || t('下载热备失败'), 'error');
        } finally {
          backingUp = false;
          if (active()) {
            backupBtn.disabled = false;
            backupBtn.textContent = t('下载数据库热备（SQLite）');
          }
        }
      },
    );
    backupBtn.id = 'diagnostics-backup-btn';
    backupBtn.disabled = backingUp;

    actions.append(refreshBtn, backupBtn, checkBtn);
    headRow.append(actions);

    const checkResultBox = el('div', 'pg-diag-check-result');
    checkResultBox.id = 'diagnostics-check-result';
    checkResultBox.setAttribute('role', 'status');
    checkResultBox.setAttribute('aria-live', 'polite');
    renderCheckResult(checkResultBox);

    headerCard.append(headRow, checkResultBox);
    root.append(headerCard);

    // 2-column grid: Runtime + Capabilities
    const topGrid = el('div', 'pg-diag-grid');

    const runtimeCard = el('section', 'pg-settings-card');
    runtimeCard.append(cardHead(el, t('PHP 运行环境与扩展')));
    const runtimeList = el('dl', 'pg-diag-kv-list');
    for (const [label, value] of [
      [t('PHP 版本'), runtime.php_version || '—'],
      [t('SAPI 接口'), runtime.sapi || '—'],
      [t('内存上限'), runtime.memory_limit || '—'],
      [t('PHP 上传上限'), runtime.upload_max_filesize || '—'],
      [t('POST 体积上限'), runtime.post_max_size || '—'],
      [t('站点单文件上限'), bytes(Number(runtime.max_upload_bytes || 0))],
    ]) {
      const row = el('div', 'pg-diag-kv-row');
      row.append(el('dt', 'muted', label), el('dd', 'pg-mono pg-tabular', String(value)));
      runtimeList.append(row);
    }
    runtimeCard.append(runtimeList);

    const extGroups = [
      [t('必需扩展'), runtime.extensions?.required || {}, true],
      [t('可选扩展'), runtime.extensions?.optional || {}, false],
    ];
    for (const [groupLabel, map, isRequired] of extGroups) {
      const subTitle = el('p', 'pg-diag-sublabel muted', groupLabel);
      const extGrid = el('div', 'pg-diag-ext-grid');
      for (const [name, loaded] of Object.entries(map)) {
        const tone = loaded ? 'ok' : (isRequired ? 'danger' : 'neutral');
        const chip = el('span', `pg-diag-ext-chip is-${tone}`);
        chip.append(el('span', 'pg-mono', name), el('span', 'pg-diag-ext-state', loaded ? t('已加载') : t('缺失')));
        extGrid.append(chip);
      }
      runtimeCard.append(subTitle, extGrid);
    }
    topGrid.append(runtimeCard);

    const capCard = el('section', 'pg-settings-card');
    capCard.append(cardHead(el, t('媒体编解码与数据库引擎')));
    const capList = el('dl', 'pg-diag-kv-list');
    for (const [label, badgeNode] of [
      [t('WebP 编码'), statusBadge(el, caps.webp ? t('可用') : t('不可用'), caps.webp ? 'ok' : 'warn')],
      [t('AVIF 编码'), statusBadge(el, caps.avif ? t('可用') : t('未启用'), caps.avif ? 'ok' : 'neutral')],
      [t('HEIC 服务端转码'), statusBadge(el, caps.heic_server_transcode ? t('可用') : t('未启用'), caps.heic_server_transcode ? 'ok' : 'neutral')],
      [t('视频处理 (FFmpeg)'), statusBadge(el, caps.video_available ? t('可用') : t('不可用'), caps.video_available ? 'ok' : 'neutral')],
      [t('SQLite 版本'), el('span', 'pg-mono pg-tabular', String(caps.sqlite_version || '—'))],
      [t('Schema 版本'), el('span', 'pg-mono pg-tabular', `schema ${Number(caps.schema_version || 0)}`)],
      [t('FTS5 搜索索引'), statusBadge(el, caps.fts5_ready ? t('就绪') : t('未就绪'), caps.fts5_ready ? 'ok' : 'danger')],
    ]) {
      const row = el('div', 'pg-diag-kv-row');
      const dd = el('dd', '');
      dd.append(badgeNode);
      row.append(el('dt', 'muted', label), dd);
      capList.append(row);
    }
    capCard.append(capList);

    // SQLite & Disk Health Meter inside the right column card below capabilities
    const diskBox = el('div', 'pg-diag-storage-box');
    diskBox.append(el('p', 'pg-diag-sublabel muted', t('SQLite 与运行磁盘空间')));
    const dbGrid = el('div', 'pg-diag-db-pills');
    for (const [lbl, val] of [
      [t('主库'), storage.db_bytes],
      ['WAL', storage.wal_bytes],
      ['SHM', storage.shm_bytes],
      [t('合计'), storage.sqlite_total_bytes],
    ]) {
      const pill = el('div', 'pg-diag-db-pill');
      pill.append(el('span', 'muted', lbl), el('strong', 'pg-tabular', bytes(Number(val || 0))));
      dbGrid.append(pill);
    }
    diskBox.append(dbGrid);

    const diskTotal = storage.disk_total_bytes;
    const diskFree = storage.disk_free_bytes;
    const diskUsed = storage.disk_used_bytes;
    const diskPct = typeof storage.disk_used_percent === 'number' ? Math.max(0, Math.min(100, storage.disk_used_percent)) : null;
    if (diskTotal !== null && diskFree !== null && diskPct !== null) {
      const meter = el('div', 'pg-quota-meter pg-diag-disk-meter');
      const top = el('div', 'pg-quota-meter-head');
      top.append(
        el('span', 'pg-tabular pg-quota-used', `${t('已用')} ${bytes(Number(diskUsed || 0))} / ${bytes(Number(diskTotal))}`),
        el('span', 'muted pg-tabular pg-quota-meta', `${diskPct.toFixed(1)}% · ${t('剩余')} ${bytes(Number(diskFree))}`),
      );
      const track = el('div', 'pg-quota-track');
      track.setAttribute('role', 'progressbar');
      track.setAttribute('aria-valuemin', '0');
      track.setAttribute('aria-valuemax', '100');
      track.setAttribute('aria-valuenow', String(Math.round(diskPct)));
      track.setAttribute('aria-label', t('运行目录磁盘使用率'));
      const fill = el('div', 'pg-quota-fill');
      if (diskPct >= 90) fill.classList.add('is-danger');
      else if (diskPct >= 75) fill.classList.add('is-warn');
      fill.style.width = `${diskPct}%`;
      track.append(fill);
      meter.append(top, track);
      diskBox.append(meter);
    } else {
      diskBox.append(el('p', 'muted pg-diag-empty', t('当前环境未提供磁盘空间探测信息。')));
    }
    capCard.append(diskBox);
    topGrid.append(capCard);
    root.append(topGrid);

    // 5 Queues Monitoring Table
    const queuesCard = el('section', 'pg-settings-card pg-settings-card-wide');
    queuesCard.append(cardHead(
      el,
      t('异步后台队列监控'),
      `${t('采样时间')}：${formatTimestamp(data?.checked_at, t)}`,
    ));
    const wrap = el('div', 'management-table-wrap manage-table-wrap');
    const table = el('table', 'management-table manage-table pg-diag-queues-table');
    table.id = 'diagnostics-queues-table';
    const thead = el('thead');
    const headTr = el('tr');
    for (const label of [t('队列'), t('待处理'), t('处理中'), t('异常 / 失败'), t('最老待处理时间'), t('操作')]) {
      headTr.append(el('th', '', label));
    }
    thead.append(headTr);
    const tbody = el('tbody');

    for (const [key, title, desc] of QUEUE_META) {
      const q = queues[key] || { available: false, pending: 0, processing: 0, failed: 0, oldest_created_at: null };
      const tr = el('tr');
      tr.dataset.queue = key;

      const nameTd = el('td', '');
      nameTd.append(el('strong', '', t(title)));
      const sub = el('div', 'muted pg-diag-queue-desc', `${t(desc)} · `);
      sub.append(el('span', 'pg-mono', key));
      nameTd.append(sub);
      if (key === 'upload_jobs' && Number(q.expired_pending || 0) > 0) {
        nameTd.append(el('div', 'muted pg-diag-queue-desc pg-tabular', `${t('已过期待清理')}：${Number(q.expired_pending)}`));
      }

      const pendingTd = el('td', 'pg-tabular');
      const pendingVal = Number(q.pending || 0);
      pendingTd.append(q.available ? statusBadge(el, String(pendingVal), pendingVal > 0 ? 'warn' : 'ok') : el('span', 'muted', '—'));

      const procTd = el('td', 'pg-tabular', q.available ? String(Number(q.processing || 0)) : '—');

      const failTd = el('td', 'pg-tabular');
      const failVal = Number(q.failed || 0);
      failTd.append(q.available ? statusBadge(el, String(failVal), failVal > 0 ? 'danger' : 'neutral') : el('span', 'muted', '—'));

      const oldestTd = el('td', 'pg-tabular muted', formatTimestamp(q.oldest_created_at, t));

      const actionTd = el('td', 'pg-diag-action-cell');
      if (RETRYABLE_QUEUES.has(key) && q.available && failVal > 0) {
        const retryBtn = makeButton(t('重试失败任务'), 'secondary small', async () => {
          if (retryBtn.disabled || !active()) return;
          retryBtn.disabled = true;
          try {
            const res = await api('/api/manage/diagnostics/retry-queue', {
              method: 'POST',
              body: { queue: key },
              signal: state.routeController?.signal,
            });
            if (!active()) return;
            notify(`${t('已重置失败任务')}：${Number(res?.requeued_count || 0)}`);
            await load();
          } catch (error) {
            if (!active() || error?.name === 'AbortError') return;
            notify(error?.message || t('重试失败任务出错'), 'error');
            retryBtn.disabled = false;
          }
        });
        retryBtn.dataset.retryQueue = key;
        actionTd.append(retryBtn);
      } else {
        actionTd.append(el('span', 'muted', '—'));
      }

      tr.append(nameTd, pendingTd, procTd, failTd, oldestTd, actionTd);
      tbody.append(tr);
    }
    table.append(thead, tbody);
    wrap.append(table);
    queuesCard.append(wrap);
    root.append(queuesCard);

    content.replaceChildren(root);
  }

  await load();
}
