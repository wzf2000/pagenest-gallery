// Browser-owned resume records contain IDs and digests, never account credentials or file bytes.
const PREFIX = 'gallery-upload-resume:';
const LOST_RESUME_MESSAGE = '原任务已过期、已清理或结果已删除，不能恢复。请先在个人图库确认原文件；如需重新上传，可再次点击上传。';
const memory = new Map();
const validId = (value) => typeof value === 'string' && /^[a-f0-9]{20}$/.test(value);
const keyFor = (user, digest) => PREFIX + user + ':' + digest;

export function canResumeUpload(state, file) {
  return Boolean(state.features.chunked_uploads && state.user && file instanceof File && file.size >= 4 * 1024 * 1024 && globalThis.crypto?.subtle && globalThis.TextEncoder);
}
async function digest(value) {
  const result = await crypto.subtle.digest('SHA-256', value);
  return Array.from(new Uint8Array(result), (byte) => byte.toString(16).padStart(2, '0')).join('');
}
function fieldsFrom(data) {
  const fields = {};
  for (const key of ['title', 'description', 'visibility', 'album_id', 'category_id', 'expires_in', 'exif_mode']) {
    const value = data.get(key);
    if (typeof value === 'string' && (value !== '' || !['album_id', 'category_id'].includes(key))) fields[key] = ['title', 'description'].includes(key) ? value.trim() : value;
  }
  for (const key of ['sensitive', 'is_panorama', 'deduplicate']) {
    const value = data.get(key); if (value !== null) fields[key] = value === 'true' || value === '1';
  }
  const tags = data.getAll('tags[]').filter((value) => typeof value === 'string');
  if (tags.length) fields.tags = tags;
  return fields;
}
function read(key, user, sha256) {
  let record = memory.get(key);
  try { const raw = localStorage.getItem(key); if (raw) record = JSON.parse(raw); } catch {}
  return record && validId(record.id) && record.user_id === user && record.sha256 === sha256 ? record : null;
}
function save(key, record) {
  memory.set(key, record);
  try { localStorage.setItem(key, JSON.stringify(record)); } catch {}
}
function forget(record) {
  const key = keyFor(record.user_id, record.sha256); memory.delete(key);
  try { localStorage.removeItem(key); } catch {}
}
function sameActor(ctx, actor) {
  if (ctx.state.user?.id !== actor) throw new Error('登录账号已变化，请重新选择文件后上传。');
}
export async function cancelResumableUpload(ctx, record, { stopIfMissing = false } = {}) {
  if (!record || ctx.state.user?.id !== record.user_id || !validId(record.id)) throw new Error('当前账号无法取消此分片任务。');
  let missing = false;
  try { await ctx.api('/api/uploads/' + record.id, { method: 'DELETE' }); }
  catch (error) { if (![404, 410].includes(error.status)) throw error; missing = true; }
  forget(record); ctx.onResumeChanged?.(null);
  if (missing && stopIfMissing) throw new Error(LOST_RESUME_MESSAGE);
}

export async function resumableUpload(ctx, file, data, onProgress) {
  const actor = ctx.state.user?.id;
  if (!validId(actor) || !canResumeUpload(ctx.state, file)) throw new Error('当前文件不满足分片上传条件。');
  ctx.onStatus?.('正在校验文件并查找续传进度…');
  const sha256 = await digest(await file.arrayBuffer()); sameActor(ctx, actor);
  const fields = fieldsFrom(data);
  const fieldsHash = await digest(new TextEncoder().encode(JSON.stringify([file.name, file.size, fields]))); sameActor(ctx, actor);
  const key = keyFor(actor, sha256);
  let record = read(key, actor, sha256), upload = null;
  const validate = (status, job) => {
    if (!status || status.id !== job.id || status.sha256 !== sha256 || Number(status.size) !== file.size || Number(status.chunk_size) !== 1048576) throw new Error('分片任务与当前文件不匹配，请取消该任务后重新上传。');
  };
  const recovered = async (job, changed) => {
    ctx.onStatus?.(changed ? '任务此前已完成，正在更新当前上传选项…' : '正在取回已完成的上传结果…');
    let result;
    try { result = await ctx.api('/api/uploads/' + job.id + '/complete', { method: 'POST', body: {} }); sameActor(ctx, actor); }
    catch (error) { if ([404, 410].includes(error.status)) { forget(job); ctx.onResumeChanged?.(null); throw new Error(LOST_RESUME_MESSAGE); } throw error; }
    if (!Array.isArray(result.items) || result.items.length !== 1) throw new Error('服务未返回完整上传结果，请再次点击上传以恢复此任务。');
    if (changed) {
      const image = result.items[0];
      if (fields.exif_mode && fields.exif_mode !== image.exif_mode) throw new Error('任务此前已完成，原文件的拍摄信息处理方式不能通过修改选项改变。请先在个人图库确认原文件，再决定删除或另存；本次没有重新上传。');
      const name = image.filename || file.name;
      const patch = { title: fields.title || name.replace(/\.[^.]*$/, '') || '未命名图片', description: fields.description || '', visibility: fields.visibility || 'public' };
      for (const name of ['sensitive', 'is_panorama', 'expires_in']) if (Object.hasOwn(fields, name)) patch[name] = fields[name];
      if (ctx.state.features.albums) patch.album_id = fields.album_id || null;
      if (ctx.state.features.tags) patch.tags = fields.tags || [];
      if (ctx.state.features.categories) patch.category_id = fields.category_id || null;
      try { const updated = await ctx.api('/api/images/' + image.id, { method: 'PATCH', body: patch }); sameActor(ctx, actor); if (!updated.image || updated.image.id !== image.id) throw new Error('服务未确认文件更新。'); result.items = [updated.image]; }
      catch (error) { throw new Error('任务此前已上传完成，但更新当前选项失败：' + error.message + '。请重试，或在个人图库确认该文件的访问范围。'); }
    }
    forget(job); ctx.onResumeChanged?.(null); return result;
  };
  if (record) {
    ctx.onResumeChanged?.(record);
    try { const result = await ctx.api('/api/uploads/' + record.id); sameActor(ctx, actor); upload = result.upload; validate(upload, record); }
    catch (error) {
      if (![404, 410].includes(error.status)) throw error;
      forget(record); ctx.onResumeChanged?.(null); throw new Error(LOST_RESUME_MESSAGE);
    }
    if (record && record.fields_hash !== fieldsHash) {
      if (upload.state === 'complete') return recovered(record, true);
      ctx.onStatus?.('上传选项已更改，正在更新分片任务…');
      try { await cancelResumableUpload(ctx, record, { stopIfMissing: true }); sameActor(ctx, actor); record = null; upload = null; }
      catch (error) {
        if (error.status !== 409) throw error;
        // Completion in another tab may win the race after GET. A completed
        // proof must remain recoverable rather than creating a second image.
        try { const result = await ctx.api('/api/uploads/' + record.id); sameActor(ctx, actor); upload = result.upload; validate(upload, record); }
        catch (missing) { if ([404, 410].includes(missing.status)) { forget(record); ctx.onResumeChanged?.(null); throw new Error(LOST_RESUME_MESSAGE); } throw missing; }
        if (upload.state === 'complete') return recovered(record, true);
        throw error;
      }
    }
  }
  if (!record) {
    const captchaToken = await ctx.requestCaptchaToken?.(); sameActor(ctx, actor);
    const body = { filename: file.name, size: file.size, sha256, fields };
    if (typeof captchaToken === 'string' && captchaToken !== '') body.captcha_token = captchaToken;
    const result = await ctx.api('/api/uploads', { method: 'POST', body }); sameActor(ctx, actor);
    upload = result.upload;
    if (!validId(upload?.id)) throw new Error('服务返回的分片任务无效。');
    record = { id: upload.id, user_id: actor, sha256, fields_hash: fieldsHash };
    save(key, record); ctx.onResumeChanged?.(record);
  }
  validate(upload, record);
  if (upload.state === 'complete') return recovered(record, false);
  const count = Math.ceil(file.size / upload.chunk_size);
  const received = new Set((Array.isArray(upload.received) ? upload.received : []).filter((index) => Number.isInteger(index) && index >= 1 && index <= count));
  const progress = () => { let total = 0; for (const index of received) total += Math.min(upload.chunk_size, file.size - (index - 1) * upload.chunk_size); onProgress(Math.round(total / file.size * 100)); };
  progress();
  if (received.size) ctx.onStatus?.(`继续上传：已完成 ${received.size}/${count} 个分片。`);
  for (let index = 1; index <= count; index++) {
    if (received.has(index)) continue;
    sameActor(ctx, actor);
    const from = (index - 1) * upload.chunk_size;
    await ctx.api('/api/uploads/' + record.id + '/chunks/' + index, { method: 'PUT', body: file.slice(from, Math.min(file.size, from + upload.chunk_size), 'application/octet-stream') });
    sameActor(ctx, actor); received.add(index); progress();
  }
  ctx.onStatus?.('文件已传输，正在校验并生成预览…');
  const result = await ctx.api('/api/uploads/' + record.id + '/complete', { method: 'POST', body: {} }); sameActor(ctx, actor);
  if (!Array.isArray(result.items) || !result.items.length) throw new Error('服务未返回上传结果，请再次点击上传以恢复此任务。');
  forget(record); ctx.onResumeChanged?.(null); return result;
}
