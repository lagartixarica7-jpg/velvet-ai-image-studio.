'use strict';

const GENERATION_PAUSED = true;
const DB_NAME = 'velvet-local-library';
const DB_VERSION = 1;
const STORE_NAME = 'images';
const HORDE_BASE = 'https://stablehorde.net/api/v2';
const ANONYMOUS_HORDE_KEY = '0000000000';
const MAX_BACKUP_BYTES = 350 * 1024 * 1024;
const PC_TOKEN_KEY = 'velvet-pc-pairing-token';
const GENERATION_MODE_KEY = 'velvet-generation-mode';

let dbPromise;
let currentAspect = { width: 512, height: 512 };
let latestPreviewId = null;
let importFile = null;
let generationController = null;
let renderedObjectUrls = new Map();
let detailObjectUrl = null;
let currentRecords = [];
let generationMode = localStorage.getItem(GENERATION_MODE_KEY) || 'cloud';
let pcBridgeAvailable = false;

const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];

function makeId() {
  return typeof crypto !== 'undefined' && crypto.randomUUID
    ? crypto.randomUUID()
    : `img-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

function openDatabase() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    if (!('indexedDB' in window)) {
      reject(new Error('This browser does not support IndexedDB, which is required for the private image library.'));
      return;
    }
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const database = request.result;
      if (!database.objectStoreNames.contains(STORE_NAME)) {
        const store = database.createObjectStore(STORE_NAME, { keyPath: 'id' });
        store.createIndex('createdAt', 'createdAt', { unique: false });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error('Could not open the local image library.'));
    request.onblocked = () => reject(new Error('The image library is open in another tab. Close the other tab and refresh.'));
  });
  return dbPromise;
}

async function runStore(mode, operation) {
  const database = await openDatabase();
  return new Promise((resolve, reject) => {
    const transaction = database.transaction(STORE_NAME, mode);
    const store = transaction.objectStore(STORE_NAME);
    let request;
    try {
      request = operation(store);
    } catch (error) {
      reject(error);
      return;
    }
    let requestResult;
    if (request) {
      request.onsuccess = () => { requestResult = request.result; };
      request.onerror = () => reject(request.error || new Error('The local database operation failed.'));
    }
    transaction.oncomplete = () => resolve(requestResult);
    transaction.onerror = () => reject(transaction.error || new Error('The local database transaction failed.'));
    transaction.onabort = () => reject(transaction.error || new Error('The local database transaction was cancelled.'));
  });
}

async function saveRecord(record) {
  await runStore('readwrite', store => store.put(record));
  return record;
}

async function getRecord(id) {
  return runStore('readonly', store => store.get(id));
}

async function getAllRecords() {
  const records = await runStore('readonly', store => store.getAll());
  return (records || []).sort((a, b) => b.createdAt - a.createdAt);
}

async function deleteRecord(id) {
  await runStore('readwrite', store => store.delete(id));
}

async function deleteAllRecords() {
  await runStore('readwrite', store => store.clear());
}

async function putMany(records) {
  const database = await openDatabase();
  return new Promise((resolve, reject) => {
    const transaction = database.transaction(STORE_NAME, 'readwrite');
    const store = transaction.objectStore(STORE_NAME);
    for (const record of records) store.put(record);
    transaction.oncomplete = resolve;
    transaction.onerror = () => reject(transaction.error || new Error('Could not restore the backup.'));
    transaction.onabort = () => reject(transaction.error || new Error('Backup restore was cancelled.'));
  });
}

function revokeRenderedUrls() {
  for (const url of renderedObjectUrls.values()) URL.revokeObjectURL(url);
  renderedObjectUrls.clear();
}

function makeObjectUrl(blob, recordId) {
  if (recordId && renderedObjectUrls.has(recordId)) return renderedObjectUrls.get(recordId);
  const url = URL.createObjectURL(blob);
  if (recordId) renderedObjectUrls.set(recordId, url);
  return url;
}

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, character => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  })[character]);
}

function formatDate(timestamp) {
  try {
    return new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(timestamp));
  } catch {
    return new Date(timestamp).toLocaleString();
  }
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return '—';
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let size = bytes / 1024;
  let unit = units[0];
  for (let i = 1; i < units.length && size >= 1024; i++) {
    size /= 1024;
    unit = units[i];
  }
  return `${size.toFixed(size >= 100 ? 0 : 1)} ${unit}`;
}

function showToast(message, type = 'success') {
  const toast = document.createElement('div');
  toast.className = `toast ${type === 'error' ? 'error' : ''}`;
  toast.textContent = message;
  $('#toast-region').append(toast);
  window.setTimeout(() => toast.remove(), 4200);
}

function showView(viewName) {
  const view = ['create', 'gallery', 'prompts', 'settings'].includes(viewName) ? viewName : 'create';
  $$('.view').forEach(element => element.classList.toggle('active', element.id === `view-${view}`));
  $$('.nav-item[data-view]').forEach(element => element.classList.toggle('active', element.dataset.view === view));
  $('#breadcrumb-current').textContent = ({ create: 'Create', gallery: 'My gallery', prompts: 'Prompt history', settings: 'Settings & backup' })[view];
  $('#sidebar').classList.remove('open');
  if (view === 'gallery' || view === 'prompts' || view === 'create') refreshLibraryViews();
  if (view === 'settings') refreshStorageInfo();
  window.location.hash = view;
}

function setGenerationStatus(title, message, visible = true) {
  $('#generation-status').classList.toggle('hidden', !visible);
  $('#generation-status-title').textContent = title;
  $('#generation-status-text').textContent = message;
}

function delay(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new DOMException('Generation cancelled.', 'AbortError'));
    const timer = window.setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    function onAbort() {
      window.clearTimeout(timer);
      reject(new DOMException('Generation cancelled.', 'AbortError'));
    }
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function readJsonResponse(response, label) {
  let payload;
  try { payload = await response.json(); }
  catch { throw new Error(`${label} returned an unreadable response.`); }
  if (!response.ok) {
    const detail = payload?.message || payload?.error || response.statusText;
    throw new Error(`${label} failed (${response.status}): ${detail}`);
  }
  return payload;
}

async function generateWithStableHorde(prompt, aspect, signal) {
  const headers = {
    'Content-Type': 'application/json',
    'apikey': ANONYMOUS_HORDE_KEY,
    'Client-Agent': 'velvet-image-studio:0.1.0:github-pages'
  };
  const payload = {
    prompt,
    params: {
      sampler_name: 'k_euler',
      cfg_scale: 7,
      steps: 25,
      width: aspect.width,
      height: aspect.height,
      n: 1
    },
    nsfw: false,
    censor_nsfw: true,
    trusted_workers: false
  };

  setGenerationStatus('Joining the free generation queue…', 'Your prompt has been sent to Stable Horde. Waiting for an available community worker.');
  const submitResponse = await fetch(`${HORDE_BASE}/generate/async`, {
    method: 'POST', headers, body: JSON.stringify(payload), signal
  });
  const submission = await readJsonResponse(submitResponse, 'Image request');
  if (!submission.id) throw new Error(submission.message || 'The image service did not return a generation ID.');

  let checks = 0;
  const startedAt = Date.now();
  // Free community queues can exceed the provider's initial estimate.
  // Keep checking for up to 60 minutes instead of timing out after 15.
  while (checks < 720) {
    await delay(5000, signal);
    checks += 1;
    const checkResponse = await fetch(`${HORDE_BASE}/generate/check/${encodeURIComponent(submission.id)}`, { headers, signal });
    const check = await readJsonResponse(checkResponse, 'Queue check');
    if (check.faulted) throw new Error('The image service reported a generation error. Please try again with a different prompt.');
    const queuePosition = Number.isFinite(check.queue_position) ? ` Queue position: ${check.queue_position}.` : '';
    const wait = Number.isFinite(check.wait_time) ? ` Estimated wait: about ${Math.max(1, Math.ceil(check.wait_time / 60))} min.` : '';
    const elapsed = Math.floor((Date.now() - startedAt) / 60000);
    setGenerationStatus(check.done ? 'Your image is ready…' : 'Your image is in the queue…', check.done ? 'Retrieving your result.' : `The community workers are processing requests.${queuePosition}${wait} Elapsed: ${elapsed} min.`);
    if (check.done) {
      const statusResponse = await fetch(`${HORDE_BASE}/generate/status/${encodeURIComponent(submission.id)}`, { headers, signal });
      const status = await readJsonResponse(statusResponse, 'Image result');
      const generation = status.generations?.[0];
      if (!generation?.img) throw new Error('The service finished but did not return an image.');
      return { blob: await imageValueToBlob(generation.img), model: generation.model || 'Stable Horde' };
    }
  }
  throw new Error('The free generation queue has taken longer than 60 minutes. Velvet stopped checking, but the provider may still finish the queued job. Please try again later.');
}

async function imageValueToBlob(imageValue) {
  if (imageValue instanceof Blob) return imageValue;
  if (typeof imageValue !== 'string') throw new Error('The image service returned an unsupported image format.');
  if (/^https?:\/\//i.test(imageValue)) {
    const response = await fetch(imageValue);
    if (!response.ok) throw new Error('Could not retrieve the generated image from the image service.');
    return response.blob();
  }
  const match = imageValue.match(/^data:(image\/[\w.+-]+);base64,(.+)$/s);
  const mimeType = match ? match[1] : 'image/webp';
  const encoded = match ? match[2] : imageValue.replace(/\s/g, '');
  let binary;
  try { binary = atob(encoded); }
  catch { throw new Error('The image service returned invalid image data.'); }
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return new Blob([bytes], { type: mimeType });
}

async function refreshPcEngineStatus() {
  const indicator = $('#pc-status-indicator');
  const statusText = $('#pc-engine-status');
  try {
    const response = await fetch('/api/status', { cache: 'no-store', headers: { Accept: 'application/json' } });
    if (!response.ok) throw new Error('Not a Velvet PC bridge.');
    const status = await response.json();
    pcBridgeAvailable = status.engine === 'ComfyUI';
    if (!localStorage.getItem(GENERATION_MODE_KEY) && pcBridgeAvailable) {
      generationMode = 'pc';
      localStorage.setItem(GENERATION_MODE_KEY, 'pc');
    }
    if (indicator) {
      indicator.classList.toggle('online', pcBridgeAvailable && status.online);
      indicator.classList.toggle('checking', pcBridgeAvailable && !status.online);
    }
    if (statusText) {
      statusText.textContent = !pcBridgeAvailable
        ? 'PC engine not detected on this address'
        : status.online
          ? 'PC bridge found · ComfyUI is online'
          : 'PC bridge found · ComfyUI is not running yet';
    }
    if ($('#pc-engine-help') && pcBridgeAvailable) {
      $('#pc-engine-help').textContent = status.online
        ? 'This page is being served by your PC bridge. Pair this phone using the code printed in the PC terminal. The code is saved only in this phone browser.'
        : 'The PC bridge is reachable, but ComfyUI is offline. Start ComfyUI on the PC, then test the connection again.';
    }
    updateEngineControls();
    return status;
  } catch {
    pcBridgeAvailable = false;
    if (indicator) {
      indicator.classList.remove('online', 'checking');
    }
    if (statusText) statusText.textContent = 'PC engine not detected · open the LAN address printed by the PC bridge';
    if ($('#pc-engine-help')) {
      $('#pc-engine-help').textContent = 'To use PC mode, start the Velvet bridge on your PC and open its http://LAN-IP:8765 address on your phone while both devices are on the same Wi-Fi.';
    }
    updateEngineControls();
    return null;
  }
}

function updateEngineControls() {
  $('[data-engine]').forEach(button => button.classList.toggle('selected', button.dataset.engine === generationMode));
  const note = $('#engine-note');
  if (!note) return;
  if (generationMode === 'pc') {
    note.textContent = pcBridgeAvailable
      ? 'Local PC mode · the prompt is processed on your PC and the image is saved on this phone.'
      : 'PC mode needs the phone to open Velvet from the PC bridge LAN address.';
  } else {
    note.textContent = 'Free community cloud generation · queue times and availability may vary.';
  }
}

function setGenerationMode(mode) {
  generationMode = mode === 'pc' ? 'pc' : 'cloud';
  localStorage.setItem(GENERATION_MODE_KEY, generationMode);
  updateEngineControls();
  showToast(generationMode === 'pc' ? 'PC generation selected.' : 'Free cloud generation selected.');
}

async function savePcPairingToken() {
  const token = $('#pc-pairing-token').value.trim();
  if (!token) {
    showToast('Paste the pairing code displayed in the PC engine terminal.', 'error');
    return;
  }
  localStorage.setItem(PC_TOKEN_KEY, token);
  showToast('Pairing code saved in this phone browser only.');
  await testPcConnection();
}

async function testPcConnection() {
  const token = localStorage.getItem(PC_TOKEN_KEY) || $('#pc-pairing-token').value.trim();
  if (!pcBridgeAvailable) {
    await refreshPcEngineStatus();
    if (!pcBridgeAvailable) {
      showToast('This page is not connected to the PC bridge. Open the LAN address printed on your PC.', 'error');
      return;
    }
  }
  if (!token) {
    showToast('Enter the pairing code from the PC terminal first.', 'error');
    return;
  }
  const button = $('#test-pc-connection');
  if (button) {
    button.disabled = true;
    button.textContent = 'Testing…';
  }
  try {
    const response = await fetch('/api/test', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
      cache: 'no-store'
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(result.error || 'Could not connect to the PC engine.');
    showToast(result.message || 'Phone paired with the PC engine.');
    if ($('#pc-status-indicator')) $('#pc-status-indicator').classList.add('online');
    if ($('#pc-engine-status')) $('#pc-engine-status').textContent = 'Phone paired · PC engine ready';
    setGenerationMode('pc');
  } catch (error) {
    showToast(error.message || 'PC connection test failed.', 'error');
  } finally {
    if (button) {
      button.disabled = false;
      button.textContent = 'Test connection';
    }
  }
}

async function generateWithPc(prompt, aspect, signal) {
  const token = localStorage.getItem(PC_TOKEN_KEY);
  if (!pcBridgeAvailable) {
    await refreshPcEngineStatus();
    if (!pcBridgeAvailable) throw new Error('Open Velvet on your phone using the LAN address printed by the PC bridge.');
  }
  if (!token) throw new Error('Pair this phone first in Settings → Connect your PC engine.');
  setGenerationStatus('Generating on your PC…', 'Your prompt is being processed by the local image engine. The PC bridge does not save a prompt history.');
  const response = await fetch('/api/generate', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      Accept: 'image/png'
    },
    body: JSON.stringify({ prompt, width: aspect.width, height: aspect.height }),
    cache: 'no-store',
    signal
  });
  if (!response.ok) {
    const error = await response.json().catch(() => ({}));
    throw new Error(error.error || `PC generation failed (${response.status}).`);
  }
  const blob = await response.blob();
  if (!blob.type.startsWith('image/')) throw new Error('The PC engine returned an invalid image.');
  return { blob, model: 'Your PC · ComfyUI' };
}

async function handleGenerate() {
  if (GENERATION_PAUSED) {
    showToast('Image generation is temporarily paused. Your local library remains available.');
    return;
  }
  const prompt = $('#prompt-input').value;
  if (!prompt.trim()) {
    showToast('Write a prompt before generating an image.', 'error');
    $('#prompt-input').focus();
    return;
  }
  if (generationController) return;
  generationController = new AbortController();
  const thisController = generationController;
  const button = $('#generate-button');
  button.disabled = true;
  $('#cancel-generation').classList.remove('hidden');
  setGenerationStatus('Preparing your image…', generationMode === 'pc' ? 'Connecting to your PC over the local network.' : 'Connecting to the free community generation network.');
  try {
    const result = generationMode === 'pc'
      ? await generateWithPc(prompt, currentAspect, thisController.signal)
      : await generateWithStableHorde(prompt, currentAspect, thisController.signal);
    if (thisController.signal.aborted) return;
    if (!result.blob.type.startsWith('image/')) throw new Error('The generation service did not return a valid image file.');
    const record = {
      id: makeId(),
      blob: result.blob,
      prompt,
      createdAt: Date.now(),
      mimeType: result.blob.type || 'image/png',
      width: currentAspect.width,
      height: currentAspect.height,
      model: result.model || (generationMode === 'pc' ? 'Your PC' : 'Stable Horde'),
      source: generationMode === 'pc' ? 'local-pc' : 'cloud'
    };
    await saveRecord(record);
    latestPreviewId = record.id;
    showPreview(record);
    $('#prompt-input').value = '';
    updatePromptCount();
    showToast('Image generated and saved to this device.');
    await refreshLibraryViews();
    refreshStorageInfo();
  } catch (error) {
    if (error.name === 'AbortError') {
      showToast('Stopped waiting for the generation result. The provider may still finish the queued job.');
    } else {
      console.error(error);
      showToast(error.message || 'Image generation failed. Please try again.', 'error');
    }
  } finally {
    if (generationController === thisController) generationController = null;
    button.disabled = false;
    $('#cancel-generation').classList.add('hidden');
    setGenerationStatus('', '', false);
  }
}

function showPreview(record) {
  const old = $('#preview-image').dataset.objectUrl;
  if (old) URL.revokeObjectURL(old);
  const url = URL.createObjectURL(record.blob);
  $('#preview-image').src = url;
  $('#preview-image').dataset.objectUrl = url;
  $('#preview-empty').classList.add('hidden');
  $('#preview-result').classList.remove('hidden');
}

function updatePromptCount() {
  $('#prompt-count').textContent = `${$('#prompt-input').value.length} / 4000`;
}

async function refreshLibraryViews() {
  try {
    revokeRenderedUrls();
    currentRecords = await getAllRecords();
    $('#gallery-count').textContent = String(currentRecords.length);
    renderRecent(currentRecords.slice(0, 4));
    renderGallery(currentRecords);
    renderPromptHistory(currentRecords);
  } catch (error) {
    console.error(error);
    showToast(error.message || 'Could not load your local library.', 'error');
  }
}

function renderRecent(records) {
  const container = $('#recent-grid');
  container.replaceChildren();
  if (!records.length) {
    const empty = document.createElement('div');
    empty.className = 'empty-inline';
    empty.textContent = 'Your saved creations will appear here.';
    container.append(empty);
    return;
  }
  for (const record of records) {
    const card = document.createElement('article');
    card.className = 'recent-card';
    card.dataset.id = record.id;
    const img = document.createElement('img');
    img.src = makeObjectUrl(record.blob, record.id);
    img.alt = record.prompt || 'Saved image';
    const info = document.createElement('div');
    info.className = 'recent-card-info';
    const prompt = document.createElement('p');
    prompt.textContent = record.prompt || 'No prompt saved';
    const date = document.createElement('small');
    date.textContent = formatDate(record.createdAt);
    info.append(prompt, date);
    card.append(img, info);
    card.addEventListener('click', () => openDetail(record.id));
    container.append(card);
  }
}

function renderGallery(records) {
  const container = $('#gallery-grid');
  const query = $('#gallery-search').value.trim().toLowerCase();
  const filtered = records.filter(record => !query || (record.prompt || '').toLowerCase().includes(query));
  container.replaceChildren();
  $('#gallery-results-count').textContent = `${filtered.length} ${filtered.length === 1 ? 'image' : 'images'}`;
  if (!filtered.length) {
    const empty = document.createElement('div');
    empty.className = 'empty-library';
    empty.innerHTML = query
      ? '<div>⌕</div><strong>No matching images</strong><p>Try another search term.</p>'
      : '<div>▧</div><strong>Your gallery is waiting</strong><p>Generate an image or add one from your device. It will be stored locally with its prompt.</p><button class="button button-primary" data-view="create">Create your first image</button>';
    container.append(empty);
    const createButton = $('[data-view="create"]', empty);
    if (createButton) createButton.addEventListener('click', () => showView('create'));
    return;
  }
  for (const record of filtered) {
    const card = document.createElement('article');
    card.className = 'gallery-card';
    const img = document.createElement('img');
    img.src = makeObjectUrl(record.blob, record.id);
    img.alt = record.prompt || 'Saved image';
    img.loading = 'lazy';
    img.addEventListener('click', () => openDetail(record.id));
    const info = document.createElement('div');
    info.className = 'gallery-card-info';
    const prompt = document.createElement('p');
    prompt.textContent = record.prompt || 'No prompt saved';
    const date = document.createElement('small');
    date.textContent = formatDate(record.createdAt);
    const actions = document.createElement('div');
    actions.className = 'gallery-card-actions';
    const viewButton = createSmallButton('View', () => openDetail(record.id));
    const useButton = createSmallButton('Reuse prompt', () => reusePrompt(record.prompt));
    const deleteButton = createSmallButton('Delete', () => removeOne(record.id), true);
    actions.append(viewButton, useButton, deleteButton);
    info.append(prompt, date, actions);
    card.append(img, info);
    container.append(card);
  }
}

function createSmallButton(label, handler, isDelete = false) {
  const button = document.createElement('button');
  button.className = `small-action${isDelete ? ' delete' : ''}`;
  button.type = 'button';
  button.textContent = label;
  button.addEventListener('click', event => {
    event.stopPropagation();
    handler();
  });
  return button;
}

function renderPromptHistory(records) {
  const container = $('#prompt-history-list');
  const query = $('#prompt-search').value.trim().toLowerCase();
  const filtered = records.filter(record => !query || (record.prompt || '').toLowerCase().includes(query));
  container.replaceChildren();
  if (!filtered.length) {
    const empty = document.createElement('div');
    empty.className = 'empty-library';
    empty.innerHTML = query
      ? '<div>⌕</div><strong>No matching prompts</strong><p>Try a different search term.</p>'
      : '<div>⌁</div><strong>No prompts yet</strong><p>Once you save images, their prompts will appear here.</p>';
    container.append(empty);
    return;
  }
  for (const record of filtered) {
    const item = document.createElement('article');
    item.className = 'history-item';
    const img = document.createElement('img');
    img.src = makeObjectUrl(record.blob, record.id);
    img.alt = 'Image created with this prompt';
    const body = document.createElement('div');
    body.className = 'history-body';
    const prompt = document.createElement('p');
    prompt.textContent = record.prompt || 'No prompt was added to this image.';
    const meta = document.createElement('small');
    meta.textContent = `${formatDate(record.createdAt)} · ${record.model || 'Saved image'}`;
    const actions = document.createElement('div');
    actions.className = 'history-actions';
    actions.append(
      createSmallButton('Copy prompt', () => copyText(record.prompt || '')),
      createSmallButton('Reuse prompt', () => reusePrompt(record.prompt || '')),
      createSmallButton('View image', () => openDetail(record.id))
    );
    body.append(prompt, meta, actions);
    item.append(img, body);
    container.append(item);
  }
}

async function openDetail(id) {
  const record = await getRecord(id);
  if (!record) return showToast('That image is no longer in your library.', 'error');
  const content = $('#detail-content');
  content.replaceChildren();
  const img = document.createElement('img');
  if (detailObjectUrl) URL.revokeObjectURL(detailObjectUrl);
  detailObjectUrl = URL.createObjectURL(record.blob);
  img.src = detailObjectUrl;
  img.alt = record.prompt || 'Saved image';
  const info = document.createElement('div');
  info.className = 'detail-info';
  const heading = document.createElement('h2');
  heading.textContent = 'Image details';
  const date = document.createElement('div');
  date.className = 'detail-date';
  date.textContent = `${formatDate(record.createdAt)} · ${formatBytes(record.blob.size)}`;
  const prompt = document.createElement('div');
  prompt.className = 'detail-prompt';
  prompt.textContent = record.prompt || 'No prompt was saved for this image.';
  const actions = document.createElement('div');
  actions.className = 'detail-actions';
  const copy = document.createElement('button');
  copy.className = 'button button-ghost';
  copy.textContent = 'Copy prompt';
  copy.addEventListener('click', () => copyText(record.prompt || ''));
  const reuse = document.createElement('button');
  reuse.className = 'button button-primary';
  reuse.textContent = 'Reuse prompt';
  reuse.addEventListener('click', () => { reusePrompt(record.prompt || ''); $('#detail-dialog').close(); });
  const download = document.createElement('button');
  download.className = 'button button-ghost';
  download.textContent = 'Download image';
  download.addEventListener('click', () => downloadBlob(record.blob, `velvet-${record.id}.${extensionFor(record.mimeType)}`));
  const remove = document.createElement('button');
  remove.className = 'button button-danger-ghost';
  remove.textContent = 'Delete';
  remove.addEventListener('click', async () => {
    if (!window.confirm('Delete this image and its saved prompt from this device?')) return;
    await deleteRecord(record.id);
    $('#detail-dialog').close();
    await refreshLibraryViews();
    await refreshStorageInfo();
    showToast('Image and prompt deleted from this device.');
  });
  actions.append(copy, reuse, download, remove);
  info.append(heading, date, prompt, actions);
  content.append(img, info);
  if (!$('#detail-dialog').open) $('#detail-dialog').showModal();
}

function extensionFor(mimeType = '') {
  const normalized = mimeType.toLowerCase();
  if (normalized.includes('jpeg') || normalized.includes('jpg')) return 'jpg';
  if (normalized.includes('webp')) return 'webp';
  if (normalized.includes('gif')) return 'gif';
  return 'png';
}

async function copyText(text) {
  if (!text) return showToast('There is no prompt to copy.', 'error');
  try {
    await navigator.clipboard.writeText(text);
    showToast('Prompt copied.');
  } catch {
    const temporary = document.createElement('textarea');
    temporary.value = text;
    document.body.append(temporary);
    temporary.select();
    const copied = document.execCommand('copy');
    temporary.remove();
    showToast(copied ? 'Prompt copied.' : 'Could not access the clipboard.', copied ? 'success' : 'error');
  }
}

function reusePrompt(prompt) {
  $('#prompt-input').value = prompt;
  updatePromptCount();
  showView('create');
  $('#prompt-input').focus();
  showToast('Prompt added to the generator.');
}

async function removeOne(id) {
  if (!window.confirm('Delete this image and its associated prompt?')) return;
  await deleteRecord(id);
  if (latestPreviewId === id) {
    latestPreviewId = null;
    $('#preview-result').classList.add('hidden');
    $('#preview-empty').classList.remove('hidden');
  }
  await refreshLibraryViews();
  await refreshStorageInfo();
  showToast('Image and prompt deleted.');
}

async function removeAll() {
  if (!currentRecords.length) {
    showToast('Your local library is already empty.');
    return;
  }
  const confirmed = window.confirm(`Delete all ${currentRecords.length} saved image(s) and their prompts from this device? This cannot be undone unless you exported a backup.`);
  if (!confirmed) return;
  await deleteAllRecords();
  latestPreviewId = null;
  $('#preview-result').classList.add('hidden');
  $('#preview-empty').classList.remove('hidden');
  await refreshLibraryViews();
  await refreshStorageInfo();
  showToast('All saved images and prompts were deleted from this device.');
}

function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1500);
}

function blobToDataUrl(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error || new Error('Could not read an image for backup.'));
    reader.readAsDataURL(blob);
  });
}

async function exportBackup() {
  const records = await getAllRecords();
  if (!records.length) return showToast('There are no images to back up yet.');
  const button = $('#export-backup');
  button.disabled = true;
  button.textContent = 'Preparing backup…';
  try {
    const backupRecords = [];
    for (let index = 0; index < records.length; index++) {
      const record = records[index];
      backupRecords.push({
        id: record.id,
        prompt: record.prompt || '',
        createdAt: record.createdAt,
        mimeType: record.mimeType || record.blob.type || 'image/png',
        width: record.width || null,
        height: record.height || null,
        model: record.model || '',
        source: record.source || 'imported',
        imageData: await blobToDataUrl(record.blob)
      });
      button.textContent = `Preparing ${index + 1}/${records.length}…`;
    }
    const backup = {
      format: 'velvet-image-library',
      version: 1,
      exportedAt: new Date().toISOString(),
      records: backupRecords
    };
    const blob = new Blob([JSON.stringify(backup)], { type: 'application/json' });
    downloadBlob(blob, `velvet-library-backup-${new Date().toISOString().slice(0, 10)}.json`);
    showToast('Your library backup has been created.');
  } catch (error) {
    console.error(error);
    showToast(error.message || 'Could not create the backup.', 'error');
  } finally {
    button.disabled = false;
    button.textContent = 'Export library backup';
  }
}

async function importBackupFile(file) {
  if (!file) return;
  if (file.size > MAX_BACKUP_BYTES) {
    showToast('This backup is larger than the 350 MB import limit. Try splitting it into smaller backups.', 'error');
    return;
  }
  try {
    const backup = JSON.parse(await file.text());
    if (backup?.format !== 'velvet-image-library' || !Array.isArray(backup.records)) {
      throw new Error('This file is not a valid Velvet library backup.');
    }
    if (backup.records.length > 10000) throw new Error('This backup contains too many records.');
    const restored = [];
    for (const item of backup.records) {
      if (!item || typeof item.imageData !== 'string' || typeof item.prompt !== 'string') continue;
      const response = await fetch(item.imageData);
      const blob = await response.blob();
      if (!blob.type.startsWith('image/')) continue;
      restored.push({
        id: typeof item.id === 'string' ? item.id : makeId(),
        blob,
        prompt: item.prompt,
        createdAt: Number(item.createdAt) || Date.now(),
        mimeType: item.mimeType || blob.type,
        width: Number(item.width) || null,
        height: Number(item.height) || null,
        model: item.model || 'Restored backup',
        source: item.source || 'restored'
      });
    }
    if (!restored.length) throw new Error('No valid image records were found in this backup.');
    await putMany(restored);
    await refreshLibraryViews();
    await refreshStorageInfo();
    showToast(`Restored ${restored.length} image(s) to this device.`);
  } catch (error) {
    console.error(error);
    showToast(error.message || 'Could not restore this backup.', 'error');
  }
}

async function refreshStorageInfo() {
  try {
    const records = await getAllRecords();
    const localBytes = records.reduce((total, record) => total + (record.blob?.size || 0), 0);
    const estimate = navigator.storage?.estimate ? await navigator.storage.estimate() : null;
    const usage = estimate?.usage ?? localBytes;
    const quota = estimate?.quota;
    $('#storage-used').textContent = `${formatBytes(localBytes)} in saved images · ${records.length} image(s)`;
    $('#storage-quota').textContent = quota ? `Browser quota: ${formatBytes(quota)}` : 'Browser quota unavailable';
    $('#storage-meter-fill').style.width = quota ? `${Math.min(100, (usage / quota) * 100)}%` : '0%';
    if (navigator.storage?.persisted) {
      const persisted = await navigator.storage.persisted();
      $('#storage-persistence').textContent = persisted
        ? 'Enhanced browser storage persistence is active. Clearing site data can still remove this library.'
        : 'This browser has not granted persistent-storage protection. Export backups regularly; clearing site data removes this library.';
    } else {
      $('#storage-persistence').textContent = 'This browser does not report persistent-storage protection. Export backups regularly.';
    }
  } catch (error) {
    $('#storage-used').textContent = 'Storage details unavailable';
    $('#storage-quota').textContent = '';
    $('#storage-persistence').textContent = error.message || 'Could not read local storage details.';
  }
}

async function requestPersistentStorage() {
  try {
    if (navigator.storage?.persist && !(await navigator.storage.persisted())) {
      const granted = await navigator.storage.persist();
      if (granted) showToast('The browser granted persistent storage for this library.');
    }
  } catch (error) {
    console.info('Persistent storage request was not available:', error);
  }
}

function openImportDialog(file) {
  if (!file) return;
  if (!file.type.startsWith('image/')) {
    showToast('Please choose an image file.', 'error');
    return;
  }
  importFile = file;
  $('#import-prompt').value = '';
  const preview = $('#import-preview');
  preview.replaceChildren();
  const image = document.createElement('img');
  image.src = URL.createObjectURL(file);
  image.alt = 'Image selected for import';
  preview.append(image);
  $('#import-dialog').showModal();
}

async function saveImportedImage(prompt) {
  if (!importFile) return;
  const record = {
    id: makeId(),
    blob: importFile,
    prompt,
    createdAt: Date.now(),
    mimeType: importFile.type,
    width: null,
    height: null,
    model: 'Imported from device',
    source: 'imported'
  };
  await saveRecord(record);
  importFile = null;
  $('#import-dialog').close();
  await refreshLibraryViews();
  await refreshStorageInfo();
  showToast('Image saved to your local gallery.');
}

function initNavigation() {
  $$('[data-view]').forEach(button => button.addEventListener('click', () => showView(button.dataset.view)));
  $('#mobile-menu').addEventListener('click', () => $('#sidebar').classList.toggle('open'));
  $('#sidebar').addEventListener('click', event => {
    if (event.target === $('#sidebar')) $('#sidebar').classList.remove('open');
  });
  window.addEventListener('hashchange', () => {
    const target = window.location.hash.replace('#', '');
    if (['create', 'gallery', 'prompts', 'settings'].includes(target)) showView(target);
  });
}

function initEvents() {
  $('[data-engine]').forEach(button => button.addEventListener('click', () => setGenerationMode(button.dataset.engine)));
  $('#save-pc-token').addEventListener('click', savePcPairingToken);
  $('#test-pc-connection').addEventListener('click', testPcConnection);
  $('#settings-use-pc').addEventListener('click', () => setGenerationMode('pc'));
  $('#settings-use-cloud').addEventListener('click', () => setGenerationMode('cloud'));
  $('#prompt-input').addEventListener('input', updatePromptCount);
  $('#clear-prompt').addEventListener('click', () => { $('#prompt-input').value = ''; updatePromptCount(); });
  $('#generate-button').addEventListener('click', handleGenerate);
  $('#cancel-generation').addEventListener('click', () => generationController?.abort());
  $$('.ratio-option').forEach(button => button.addEventListener('click', () => {
    $$('.ratio-option').forEach(option => option.classList.remove('selected'));
    button.classList.add('selected');
    currentAspect = { width: Number(button.dataset.width), height: Number(button.dataset.height) };
  }));
  $('#surprise-prompt').addEventListener('click', () => {
    const ideas = [
      'A tiny bookshop floating above a sea of clouds at golden hour, whimsical fantasy illustration, soft pastel colors, intricate details.',
      'A quiet Japanese street after the rain, warm lanterns reflecting in the pavement, cinematic photography, atmospheric night scene.',
      'A glass greenhouse hidden in a lavender field, moonlit flowers, dreamy editorial photography, delicate purple and silver tones.',
      'An explorer discovering an ancient library inside a giant tree, glowing shelves, magical realism, richly detailed concept art.',
      'A cozy bedroom filled with plants and warm afternoon sunlight, nostalgic film photography, gentle natural colors.'
    ];
    $('#prompt-input').value = ideas[Math.floor(Math.random() * ideas.length)];
    updatePromptCount();
  });
  $('#gallery-search').addEventListener('input', () => renderGallery(currentRecords));
  $('#prompt-search').addEventListener('input', () => renderPromptHistory(currentRecords));
  $('#delete-all-button').addEventListener('click', removeAll);
  $('#settings-delete-all').addEventListener('click', removeAll);
  $('#import-image-button').addEventListener('click', () => $('#image-file-input').click());
  $('#image-file-input').addEventListener('change', event => {
    openImportDialog(event.target.files?.[0]);
    event.target.value = '';
  });
  $('#cancel-import').addEventListener('click', () => { importFile = null; $('#import-dialog').close(); });
  $('#import-dialog').addEventListener('close', () => {
    const image = $('img', $('#import-preview'));
    if (image?.src.startsWith('blob:')) URL.revokeObjectURL(image.src);
  });
  $('#import-form').addEventListener('submit', async event => {
    event.preventDefault();
    try { await saveImportedImage($('#import-prompt').value); }
    catch (error) { showToast(error.message || 'Could not save this image.', 'error'); }
  });
  $('#detail-dialog').addEventListener('click', event => {
    if (event.target === $('#detail-dialog')) $('#detail-dialog').close();
  });
  $('#detail-dialog').addEventListener('close', () => {
    if (detailObjectUrl) URL.revokeObjectURL(detailObjectUrl);
    detailObjectUrl = null;
  });
  $('#close-detail').addEventListener('click', () => $('#detail-dialog').close());
  $('#open-preview').addEventListener('click', () => { if (latestPreviewId) openDetail(latestPreviewId); });
  $('#export-backup').addEventListener('click', exportBackup);
  $('#import-backup-button').addEventListener('click', () => $('#backup-file-input').click());
  $('#backup-file-input').addEventListener('change', async event => {
    const file = event.target.files?.[0];
    event.target.value = '';
    await importBackupFile(file);
  });
  $('#refresh-storage').addEventListener('click', refreshStorageInfo);
}

async function initialize() {
  initNavigation();
  initEvents();
  updatePromptCount();
  try {
    await openDatabase();
    await requestPersistentStorage();
    await refreshLibraryViews();
    await refreshStorageInfo();
    localStorage.removeItem(PC_TOKEN_KEY);
    localStorage.removeItem(GENERATION_MODE_KEY);
    if ('serviceWorker' in navigator) {
      const registrations = await navigator.serviceWorker.getRegistrations();
      await Promise.all(registrations.map(registration => registration.unregister()));
    }
    if ('caches' in window) {
      const cacheNames = await caches.keys();
      await Promise.all(cacheNames.filter(name => name.startsWith('velvet-studio-')).map(name => caches.delete(name)));
    }
    $('#generate-button').disabled = true;
    $('#generate-button').innerHTML = '<span>Ⅱ</span> Generation paused';
    const initialView = window.location.hash.replace('#', '');
    if (['create', 'gallery', 'prompts', 'settings'].includes(initialView)) showView(initialView);
  } catch (error) {
    console.error(error);
    showToast(error.message || 'The local image library could not be initialized.', 'error');
    $('#generate-button').disabled = true;
  }
}

document.addEventListener('DOMContentLoaded', initialize);