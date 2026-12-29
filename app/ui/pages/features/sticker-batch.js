import { api } from '../../core/api.js';
import { $, esc } from '../../core/dom.js';

function showStickerBatch({
  closeModelModal, modelModalShell, readAssetImage, unzipStickerImages, withAssetWrite,
  finishAssetMutation
}) {
  const overlay = modelModalShell({
    head: '批量导入表情包',
    body: `<div class="sticker-batch-progress"><progress id="sticker-batch-progress" max="1" value="0"></progress><span id="sticker-batch-progress-text">选择 ZIP 压缩包或多张图片（最多 100 张）</span></div><div class="field"><label for="sticker-batch-files">图片或 ZIP 压缩包（单张不超过 8 MiB）</label><input id="sticker-batch-files" type="file" accept=".zip,application/zip,image/png,image/jpeg,image/gif,image/webp" multiple /></div><p class="muted">使用当前配置的模型逐张分析，结果可修改后再选择性导入。</p><div id="sticker-batch-list" class="sticker-batch-list"></div>`,
    foot: '<button class="btn" id="sticker-batch-cancel">关闭</button><button class="btn" id="sticker-batch-analyze">分析图片</button><button class="btn btn-primary" id="sticker-batch-import" disabled>导入已勾选项</button>'
  });
  const filesInput = overlay.querySelector('#sticker-batch-files');
  const list = overlay.querySelector('#sticker-batch-list');
  const analyze = overlay.querySelector('#sticker-batch-analyze');
  const importer = overlay.querySelector('#sticker-batch-import');
  const progress = overlay.querySelector('#sticker-batch-progress');
  const progressText = overlay.querySelector('#sticker-batch-progress-text');
  const rows = [];
  const setProgress = (done, total, label) => { progress.max = Math.max(1, total); progress.value = done; progressText.textContent = `${label} ${done}/${total}`; };
  const draw = () => {
    list.innerHTML = rows.map((row, index) => `<article class="sticker-batch-row" data-row="${index}"><img src="${row.preview}" alt="待导入图片 ${index + 1}" /><div class="sticker-batch-fields"><label><input type="checkbox" data-field="selected" ${row.selected ? 'checked' : ''} /> 导入</label><label>名称<input data-field="desc" maxlength="80" value="${esc(row.desc)}" /></label><label>自动备注<textarea data-field="localNote" maxlength="300">${esc(row.localNote)}</textarea></label><label>标签<input data-field="tags" value="${esc(row.tags.join(', '))}" /></label><label>使用场景<textarea data-field="usage" maxlength="300">${esc(row.usage)}</textarea></label><small>${esc(row.status === 'error' ? row.error : row.status)}</small></div></article>`).join('');
    importer.disabled = !rows.some((row) => row.selected && row.status === '已分析');
  };
  filesInput.addEventListener('change', () => {
    rows.forEach((row) => URL.revokeObjectURL(row.preview)); rows.splice(0, rows.length);
    const selectedFiles = [...(filesInput.files || [])];
    (async () => {
      try {
        let files = [];
        for (const file of selectedFiles) files.push(...(/\.zip$/i.test(file.name) ? await unzipStickerImages(file) : [file]));
        if (files.length > 100) throw new Error('每批最多处理 100 张图片');
        files.forEach((file) => rows.push({ file, preview: URL.createObjectURL(file), status: '待分析', selected: true, desc: '', localNote: '', tags: [], usage: '' }));
        progressText.textContent = `已读取 ${rows.length} 张图片`;
      } catch (error) { progressText.textContent = `压缩包读取失败：${error.message}`; }
      draw();
    })();
  });
  list.addEventListener('input', (event) => {
    const field = event.target.dataset.field; const row = rows[Number(event.target.closest('[data-row]')?.dataset.row)];
    if (!row || !field) return;
    if (field === 'selected') row.selected = event.target.checked;
    else row[field] = field === 'tags' ? event.target.value.split(/[,，\s]+/).filter(Boolean) : event.target.value;
    importer.disabled = !rows.some((item) => item.selected && item.status === '已分析');
  });
  overlay.querySelector('#sticker-batch-cancel').addEventListener('click', () => { rows.forEach((row) => URL.revokeObjectURL(row.preview)); closeModelModal(overlay); });
  analyze.addEventListener('click', async () => {
    if (!rows.length) return alert('请先选择图片'); analyze.disabled = true;
    const pending = rows.filter((row) => row.status !== '已分析'); let done = 0;
    for (const row of pending) {
      setProgress(done, pending.length, '分析中');
      if (row.status === '已分析') continue;
      if (row.file.size > 8 * 1024 * 1024) { row.status = 'error'; row.error = '图片不能超过 8 MiB'; draw(); continue; }
      row.status = '分析中…'; draw();
      try { const imageDataUrl = await readAssetImage(row.file); const result = await api('/api/assets/stickers/analyze', { method: 'POST', body: JSON.stringify({ imageDataUrl }) }); Object.assign(row, result.metadata, { status: '已分析' }); }
      catch (error) { row.status = 'error'; row.error = error.message; } done += 1; setProgress(done, pending.length, '分析中'); draw();
    }
    analyze.disabled = false;
  });
  importer.addEventListener('click', async () => {
    importer.disabled = true; const selected = rows.filter((row) => row.selected && row.status === '已分析'); let imported = 0;
    await withAssetWrite(async () => {
      let done = 0;
      for (const row of selected) {
        try { await api('/api/assets/stickers', { method: 'POST', body: JSON.stringify({ imageDataUrl: await readAssetImage(row.file), desc: row.desc, localNote: row.localNote, tags: row.tags, usage: row.usage }) }); row.selected = false; row.status = '已导入'; imported += 1; }
        catch (error) { row.status = 'error'; row.error = error.message; } done += 1; setProgress(done, selected.length, '导入中'); draw();
      }
      if (imported) await finishAssetMutation(overlay);
    });
    if (!imported) importer.disabled = false;
  });
}

async function processStickerSelection(ids, label, action, { state, withAssetWrite, loadAssetObservatory }) {
  const progress = $('#asset-sticker-bulk-progress');
  const message = $('#asset-sticker-bulk-progress-text');
  if (progress) { progress.hidden = false; progress.max = ids.length; progress.value = 0; }
  let failed = 0;
  await withAssetWrite(async () => {
    for (let index = 0; index < ids.length; index += 1) {
      try { await action(ids[index]); } catch (error) { failed += 1; if (message) message.textContent = `${label} ${index + 1}/${ids.length}：${error.message}`; }
      if (progress) progress.value = index + 1;
      if (message && !failed) message.textContent = `${label} ${index + 1}/${ids.length}`;
    }
  });
  state.assetStickerSelectedIds = [];
  await loadAssetObservatory();
  const text = $('#asset-sticker-bulk-progress-text');
  if (text) text.textContent = failed ? `完成，${failed} 项失败` : '全部完成';
  if (failed) alert(`${label}：${ids.length - failed} 项成功，${failed} 项失败。失败项可重新选择后重试。`);
}

export { showStickerBatch, processStickerSelection };
