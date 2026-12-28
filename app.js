const DB = 'cartazes-db';
const VER = 2;

let db;
let products = [];
let posters = [];
let changes = [];
let newCount = 0;
let gtinCount = 0;
let deferredPrompt;
let html5QrCode = null;
let scannerRunning = false;
let lastScanned = '';
let toastTimer = null;
let backCameras = [];
let cameraIndex = 0;
let torchOn = false;
let zoomLevels = [1, 1.5, 2];
let zoomIdx = 0;
let audioCtx = null;
let sb = null;
let syncingCloud = false;

const $ = (s) => document.querySelector(s);
const $$ = (s) => document.querySelectorAll(s);

function openDB() {
  return new Promise((res, rej) => {
    const r = indexedDB.open(DB, VER);
    r.onupgradeneeded = () => {
      const d = r.result;
      if (!d.objectStoreNames.contains('data')) d.createObjectStore('data');
    };
    r.onsuccess = () => {
      db = r.result;
      res();
    };
    r.onerror = () => rej(r.error);
  });
}

function get(k) {
  return new Promise((res) => {
    const r = db.transaction('data').objectStore('data').get(k);
    r.onsuccess = () => res(r.result);
  });
}

function set(k, v) {
  return new Promise((res, rej) => {
    const r = db.transaction('data', 'readwrite').objectStore('data').put(v, k);
    r.onsuccess = () => res();
    r.onerror = () => rej(r.error);
  });
}

const money = (v) => Number(v || 0).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  }[c]));

function dec(v) {
  if (v == null) return 0;
  let s = String(v).trim().replace(/\s/g, '');
  if (s.includes(',') && s.includes('.')) s = s.replace(/\./g, '').replace(',', '.');
  else s = s.replace(',', '.');
  return Number(s) || 0;
}

function splitCSV(line) {
  const out = [];
  let cur = '';
  let q = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === '"') {
      if (q && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else {
        q = !q;
      }
    } else if (c === ';' && !q) {
      out.push(cur);
      cur = '';
    } else {
      cur += c;
    }
  }
  out.push(cur);
  return out.map((x) => x.trim());
}

function validGtin(v) {
  const s = String(v ?? '').trim();
  return /^\d{8,14}$/.test(s) ? s : null;
}

function parseCSV(text) {
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/).filter((x) => x.trim());
  if (!lines.length) throw Error('CSV vazio');

  const headers = splitCSV(lines[0]).map((x) => x.toUpperCase());
  const required = ['PRO_COD', 'PRO_DESC', 'VENDA'];
  for (const x of required) {
    if (!headers.includes(x)) throw Error('Coluna obrigatória ausente: ' + x);
  }

  const idx = Object.fromEntries(headers.map((h, i) => [h, i]));
  const lastEntryKey = [
    'ULT_ENT',
    'ULT_ENTRADA',
    'ULTIMA_ENTRADA',
    'DT_ULT_ENT',
    'DT_ENTRADA',
    'DATA_ENTRADA',
    'DATA_ULT_ENT',
    'ULT_COMPRA',
    'DT_ULT_COMPRA',
    'DATA_ULT_COMPRA',
    'ENTRADA',
  ].find((k) => idx[k] !== undefined);
  const sales90dKey = ['VENDA_90D', 'QTD_90D', 'VENDA_90', 'GIRO_90D', 'SAIDA_90D'].find(
    (k) => idx[k] !== undefined
  );
  const map = new Map();

  for (const line of lines.slice(1)) {
    const a = splitCSV(line);
    const code = String(a[idx.PRO_COD] || '').trim();
    if (!code) continue;

    let p = map.get(code);
    if (!p) {
      p = {
        code,
        description: a[idx.PRO_DESC] || '',
        departmentCode: a[idx.DEP_COD] || '',
        department: a[idx.DEP_DESC] || '',
        categoryCode: a[idx.CAT_COD] || '',
        category: a[idx.CAT_DESC] || '',
        stock: dec(a[idx.QUANTIDADE]),
        price: dec(a[idx.VENDA]),
        cost: dec(a[idx.CUSTO]),
        margin: dec(a[idx.MARK_CALC]),
        lastEntry: lastEntryKey ? String(a[idx[lastEntryKey]] || '').trim() : '',
        sales90d: sales90dKey ? dec(a[idx[sales90dKey]]) : 0,
        gtins: [],
      };
      map.set(code, p);
    }

    const g = idx.GTIN !== undefined ? validGtin(a[idx.GTIN]) : null;
    if (g && !p.gtins.includes(g)) p.gtins.push(g);
  }

  return [...map.values()];
}

async function importFile(file) {
  try {
    toast('Processando CSV...');
    if (sb && !products.length) {
      await syncFromCloud(false);
    }
    const text = new TextDecoder('windows-1252').decode(await file.arrayBuffer());
    const incoming = parseCSV(text);
    const old = new Map(products.map((p) => [p.code, p]));

    changes = [];
    newCount = 0;

    for (const p of incoming) {
      const prev = old.get(p.code);
      if (!prev) newCount++;
      else if (Math.abs(prev.price - p.price) > 0.001) {
        changes.push({
          code: p.code,
          description: p.description,
          department: p.department || '',
          category: p.category || '',
          old: prev.price,
          current: p.price,
        });
      }
    }

    products = incoming;
    gtinCount = new Set(products.flatMap((p) => p.gtins || [])).size;
    const nowIso = new Date().toISOString();

    await Promise.all([
      set('products', products),
      set('changes', changes),
      set('newCount', newCount),
      set('updatedAt', nowIso),
    ]);

    updateUI();
    const banner = $('#importResult');
    banner.classList.remove('hidden');
    banner.innerHTML = `
      <b>Importação concluída</b>
      <p><strong>${products.length.toLocaleString('pt-BR')}</strong> produtos únicos · <strong>${gtinCount.toLocaleString('pt-BR')}</strong> GTINs · ${newCount} novos · ${changes.length} preços alterados</p>
    `;
    toast('Base atualizada!');

    if (sb) {
      await pushCatalogToCloud(nowIso);
    }
  } catch (e) {
    alert('Não foi possível importar: ' + e.message);
  }
}

function go(id) {
  if (id !== 'scanner') stopScanner();

  $$('.view').forEach((v) => v.classList.remove('active'));
  const target = $('#' + id);
  if (target) target.classList.add('active');

  $$('.nav-item').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.go === id);
  });

  if (id === 'posters') renderPosters();
  if (id === 'changes') renderChanges();
  if (id === 'search') setTimeout(() => $('#searchInput').focus(), 80);

  window.scrollTo({ top: 0, behavior: 'instant' });
}

function getProductMargin(p) {
  const costNum = Number(p.cost || 0);
  const priceNum = Number(p.price || 0);
  if (Number(p.margin || 0) > 0) return Number(p.margin);
  if (costNum > 0 && priceNum > 0) return ((priceNum - costNum) / costNum) * 100;
  return null;
}

function productCard(p) {
  const added = posters.some((x) => x.code === p.code);
  const gtinLabel = p.gtins?.length
    ? `<span class="meta-chip">GTIN ${esc(p.gtins[0])}${p.gtins.length > 1 ? ` +${p.gtins.length - 1}` : ''}</span>`
    : '';
  const stockNum = Number(p.stock || 0);
  const stockClass = stockNum > 0 ? 'ok' : 'low';
  const costNum = Number(p.cost || 0);
  const marginVal = getProductMargin(p);
  const isLowMargin = marginVal !== null && marginVal < 10;
  const marginStr = marginVal !== null ? ` · ${marginVal.toFixed(1).replace('.', ',')}%` : '';
  const costLabel = costNum > 0 ? `${money(costNum)}${marginStr}` : '—';
  const entryLabel = p.lastEntry ? esc(p.lastEntry) : '—';
  const sales90d = Number(p.sales90d || 0);
  const monthly = sales90d / 3;
  const daily = sales90d / 90;
  const coverageDays = daily > 0 ? Math.round(stockNum / daily) : null;

  let giroLabel = '—';
  let giroClass = '';
  if (sales90d > 0) {
    const mFmt = monthly.toLocaleString('pt-BR', { maximumFractionDigits: 1 });
    giroLabel = `${mFmt}/mês · ${coverageDays}d`;
    if (coverageDays < 7) giroClass = 'low';
    else if (coverageDays > 90) giroClass = 'warn';
  } else if (stockNum > 0) {
    giroLabel = 'Sem giro 90d';
    giroClass = 'warn';
  }

  return `
    <article class="product-card" data-code="${esc(p.code)}">
      <div class="product-top">
        <h3>${esc(p.description)}</h3>
      </div>
      <div class="product-meta">
        <span class="meta-chip">Cód. ${esc(p.code)}</span>
        <span class="meta-chip">${esc(p.department || 'Sem departamento')}</span>
        ${p.category ? `<span class="meta-chip">${esc(p.category)}</span>` : ''}
        ${isLowMargin ? '<span class="meta-chip low-margin">Margem &lt; 10%</span>' : ''}
        ${gtinLabel}
      </div>
      <div class="product-kpis kpis-4">
        <div class="kpi-box ${stockClass}">
          <span>Estoque</span>
          <b>${stockNum.toLocaleString('pt-BR')}</b>
        </div>
        <div class="kpi-box ${isLowMargin ? 'low' : ''}">
          <span>Custo / Margem</span>
          <b>${costLabel}</b>
        </div>
        <div class="kpi-box">
          <span>Últ. entrada</span>
          <b>${entryLabel}</b>
        </div>
        <div class="kpi-box ${giroClass}">
          <span>Giro / Dura</span>
          <b>${giroLabel}</b>
        </div>
      </div>
      <div class="product-bottom">
        <div class="product-price">${money(p.price)}</div>
        <button class="btn-add-poster ${added ? 'added' : ''}" data-poster-btn="${esc(p.code)}" onclick="addPoster('${esc(p.code)}')">
          ${added ? '✓ Na lista' : '+ Adicionar placa'}
        </button>
      </div>
    </article>
  `;
}

function fillSelect(sel, values, emptyLabel) {
  if (!sel) return;
  const current = sel.value;
  const unique = [...new Set(values.map((v) => String(v || '').trim()).filter(Boolean))].sort((a, b) =>
    a.localeCompare(b, 'pt-BR')
  );
  sel.innerHTML =
    `<option value="">${emptyLabel}</option>` +
    unique.map((v) => `<option value="${esc(v)}">${esc(v)}</option>`).join('');
  if (unique.includes(current)) sel.value = current;
}

function populateFilters() {
  const sDept = $('#searchDeptFilter')?.value || '';
  fillSelect(
    $('#searchDeptFilter'),
    products.map((p) => p.department),
    'Todos os departamentos'
  );
  fillSelect(
    $('#searchCatFilter'),
    products.filter((p) => !sDept || p.department === sDept).map((p) => p.category),
    'Todas as categorias'
  );

  const prodMap = new Map(products.map((p) => [p.code, p]));
  const cDept = $('#changeDeptFilter')?.value || '';
  fillSelect(
    $('#changeDeptFilter'),
    changes.map((c) => c.department || prodMap.get(c.code)?.department || ''),
    'Todos os departamentos'
  );
  fillSelect(
    $('#changeCatFilter'),
    changes
      .filter((c) => !cDept || (c.department || prodMap.get(c.code)?.department || '') === cDept)
      .map((c) => c.category || prodMap.get(c.code)?.category || ''),
    'Todas as categorias'
  );
}

function search() {
  const input = $('#searchInput');
  const q = input.value.trim().toLocaleLowerCase('pt-BR');
  const dept = $('#searchDeptFilter')?.value || '';
  const cat = $('#searchCatFilter')?.value || '';
  const inStockOnly = $('#searchInStock')?.checked || false;
  const lowMarginOnly = $('#searchLowMargin')?.checked || false;
  const turnover = $('#searchTurnoverFilter')?.value || '';
  const sortBy = $('#searchSort')?.value || '';
  $('#clearSearch').hidden = !input.value.length;

  if (q.length < 2 && !dept && !cat && !lowMarginOnly && !turnover) {
    $('#results').innerHTML = '';
    $('#searchHint').classList.remove('hidden');
    return;
  }

  $('#searchHint').classList.add('hidden');
  let found = products.filter((p) => {
    if (dept && p.department !== dept) return false;
    if (cat && p.category !== cat) return false;
    const stock = Number(p.stock || 0);
    const s90 = Number(p.sales90d || 0);
    if (inStockOnly && stock <= 0) return false;
    if (lowMarginOnly) {
      const m = getProductMargin(p);
      if (m === null || m >= 10) return false;
    }
    if (turnover === 'stalled' && !(stock > 0 && s90 === 0)) return false;
    if (turnover === 'rupture') {
      const daily = s90 / 90;
      if (!(daily > 0 && stock / daily < 7)) return false;
    }
    if (q.length >= 2) {
      return (
        p.code.toLowerCase().includes(q) ||
        p.description.toLocaleLowerCase('pt-BR').includes(q) ||
        (p.gtins || []).some((g) => g.includes(q))
      );
    }
    return true;
  });

  if (sortBy === 'sales-desc') {
    found = [...found].sort((a, b) => Number(b.sales90d || 0) - Number(a.sales90d || 0));
  } else if (sortBy === 'name') {
    found = [...found].sort((a, b) => a.description.localeCompare(b.description, 'pt-BR'));
  } else if (sortBy === 'stock-desc') {
    found = [...found].sort((a, b) => Number(b.stock || 0) - Number(a.stock || 0));
  } else if (sortBy === 'price-asc') {
    found = [...found].sort((a, b) => Number(a.price || 0) - Number(b.price || 0));
  } else if (sortBy === 'price-desc') {
    found = [...found].sort((a, b) => Number(b.price || 0) - Number(a.price || 0));
  }

  found = found.slice(0, 50);

  $('#results').innerHTML =
    found.map(productCard).join('') ||
    `<div class="empty-state"><b>Nenhum produto encontrado</b><p>Tente outro nome, código interno, GTIN ou setor.</p></div>`;
}

function beep() {
  try {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) return;
    audioCtx = audioCtx || new Ctx();
    if (audioCtx.state === 'suspended') audioCtx.resume();
    const osc = audioCtx.createOscillator();
    const gain = audioCtx.createGain();
    osc.type = 'sine';
    osc.frequency.value = 1280;
    gain.gain.setValueAtTime(0.08, audioCtx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.001, audioCtx.currentTime + 0.09);
    osc.connect(gain);
    gain.connect(audioCtx.destination);
    osc.start();
    osc.stop(audioCtx.currentTime + 0.09);
  } catch {
    // ignore audio errors
  }
}

function findByGtin(gtin) {
  const raw = String(gtin || '').trim();
  const g = raw.replace(/\D/g, '');
  if (!g && !raw) return 0;

  const trimmed = g.replace(/^0+/, '');
  let found = g ? products.filter((p) => (p.gtins || []).includes(g)) : [];
  if (!found.length && trimmed.length >= 8) {
    found = products.filter((p) =>
      (p.gtins || []).some((code) => code.replace(/^0+/, '') === trimmed)
    );
  }
  if (!found.length && raw) {
    found = products.filter((p) => p.code === raw || (g && p.code === g));
  }

  const resEl = $('#scanResult');
  resEl.innerHTML = found.length
    ? `${found.length > 1 ? '<div class="warning-banner">Este código está ligado a mais de um produto. Escolha o correto.</div>' : ''}${found.map(productCard).join('')}`
    : `<div class="empty-state"><b>Produto não encontrado</b><p>Código ${esc(g || raw)} não localizado. Confira se a base CSV está atualizada.</p></div>`;

  if (found.length) {
    navigator.vibrate?.(80);
    beep();
    if ($('#autoAddPoster')?.checked && found.length === 1) {
      addPoster(found[0].code);
    }
  }

  setTimeout(() => resEl?.scrollIntoView({ behavior: 'smooth', block: 'nearest' }), 60);
  return found.length;
}

const BARCODE_FORMATS = () => [
  Html5QrcodeSupportedFormats.EAN_13,
  Html5QrcodeSupportedFormats.EAN_8,
  Html5QrcodeSupportedFormats.UPC_A,
  Html5QrcodeSupportedFormats.UPC_E,
  Html5QrcodeSupportedFormats.CODE_128,
  Html5QrcodeSupportedFormats.ITF,
];

function getScannerInstance() {
  if (!html5QrCode) {
    html5QrCode = new Html5Qrcode('reader', {
      verbose: false,
      formatsToSupport: BARCODE_FORMATS(),
      experimentalFeatures: { useBarCodeDetectorIfSupported: true },
    });
  }
  return html5QrCode;
}

async function setupCameraCapabilities() {
  torchOn = false;
  zoomIdx = 0;
  const torchBtn = $('#torchBtn');
  const zoomBtn = $('#zoomBtn');
  const switchBtn = $('#switchCamBtn');

  torchBtn.hidden = true;
  torchBtn.classList.remove('active');
  zoomBtn.hidden = true;
  zoomBtn.classList.remove('active');
  switchBtn.hidden = backCameras.length <= 1;

  try {
    const caps = html5QrCode.getRunningTrackCameraCapabilities?.();
    if (!caps) return;

    if (caps.focusMode && typeof caps.focusMode.isSupported === 'function' ? caps.focusMode.isSupported() : Array.isArray(caps.focusMode) && caps.focusMode.includes('continuous')) {
      await html5QrCode.applyVideoConstraints({
        advanced: [{ focusMode: 'continuous' }],
      }).catch(() => {});
    }

    const torchFeature = caps.torchFeature?.();
    if (torchFeature?.isSupported?.() || caps.torch) {
      torchBtn.hidden = false;
    }

    const zoomFeature = caps.zoomFeature?.();
    if (zoomFeature?.isSupported?.() || caps.zoom) {
      const min = zoomFeature?.min?.() ?? caps.zoom?.min ?? 1;
      const max = zoomFeature?.max?.() ?? caps.zoom?.max ?? 2;
      zoomLevels = [1, 1.5, 2].filter((z) => z >= min && z <= max);
      if (zoomLevels.length > 1) {
        zoomBtn.hidden = false;
        zoomBtn.querySelector('span').textContent = '1x';
      }
    }
  } catch (e) {
    console.warn('Camera capabilities check failed:', e);
  }
}

async function startScanner(forceDeviceId = null) {
  if (!products.length) {
    alert('Importe o CSV atualizado primeiro.');
    return;
  }
  if (!window.Html5Qrcode) {
    alert('O leitor de câmera não carregou. Verifique sua internet e atualize a página.');
    return;
  }

  try {
    const instance = getScannerInstance();

    if (!backCameras.length && Html5Qrcode.getCameras) {
      try {
        const cams = await Html5Qrcode.getCameras();
        const rear = cams.filter((c) => /back|rear|traseira|environment/i.test(c.label));
        backCameras = rear.length ? rear : cams;
      } catch {
        backCameras = [];
      }
    }

    const selectedCam = forceDeviceId
      ? { deviceId: { exact: forceDeviceId } }
      : backCameras[cameraIndex]?.id
        ? { deviceId: { exact: backCameras[cameraIndex].id } }
        : { facingMode: 'environment' };

    const config = {
      fps: 18,
      qrbox: (vw, vh) => ({
        width: Math.max(220, Math.floor(vw * 0.86)),
        height: Math.max(120, Math.floor(vh * 0.48)),
      }),
      disableFlip: false,
      videoConstraints: {
        ...selectedCam,
        width: { ideal: 1920 },
        height: { ideal: 1080 },
      },
    };

    try {
      await instance.start(selectedCam, config, onScanSuccess, () => {});
    } catch {
      await instance.start(
        { facingMode: 'environment' },
        { ...config, videoConstraints: { facingMode: 'environment' } },
        onScanSuccess,
        () => {}
      );
    }

    scannerRunning = true;
    $('#scannerPlaceholder').hidden = true;
    $('#scannerReticle').classList.remove('hidden');
    $('#scannerToolbar').classList.remove('hidden');

    const toggle = $('#toggleCamera');
    toggle.classList.add('running');
    toggle.querySelector('span').textContent = 'Parar câmera';

    const st = $('#cameraStatus');
    st.classList.add('ready');
    st.querySelector('b').textContent = 'Câmera ativa';
    st.querySelector('small').textContent = 'Alinhe o código na horizontal. Use 1.5x se for pequeno.';

    await setupCameraCapabilities();
  } catch (e) {
    console.error(e);
    scannerRunning = false;
    alert('Não foi possível abrir a câmera. No iPhone, permita o acesso à câmera em Ajustes/Safari e tente novamente. O site precisa estar em HTTPS.');
  }
}

function onScanSuccess(decodedText) {
  const raw = String(decodedText || '').trim();
  const digits = raw.replace(/\D/g, '');
  const value = digits || raw;
  if (!value || value === lastScanned) return;
  lastScanned = value;
  setTimeout(() => (lastScanned = ''), 1800);

  $('#gtinInput').value = value;
  const found = findByGtin(value);
  const continuous = $('#continuousScan')?.checked;
  if (found) {
    toast('Código lido: ' + value);
    if (!continuous) stopScanner();
  } else {
    beep();
    toast('Lido: ' + value + ' (não está no CSV)');
  }
}

async function stopScanner() {
  if (html5QrCode && scannerRunning) {
    try {
      await html5QrCode.stop();
      await html5QrCode.clear();
    } catch (e) {
      console.warn(e);
    }
  }
  scannerRunning = false;
  torchOn = false;
  zoomIdx = 0;

  const ph = $('#scannerPlaceholder');
  if (ph) ph.hidden = false;

  $('#scannerReticle')?.classList.add('hidden');
  $('#scannerToolbar')?.classList.add('hidden');

  const toggle = $('#toggleCamera');
  if (toggle) {
    toggle.classList.remove('running');
    const span = toggle.querySelector('span');
    if (span) span.textContent = 'Iniciar câmera';
  }

  const st = $('#cameraStatus');
  if (st) {
    st.classList.remove('ready');
    st.querySelector('b').textContent = 'Leitura automática';
    st.querySelector('small').textContent = 'Mantenha o código na horizontal e a ~15 cm da lente.';
  }
}

async function scanFromPhoto(file) {
  if (!products.length) {
    alert('Importe o CSV atualizado primeiro.');
    return;
  }
  if (!window.Html5Qrcode) return;
  try {
    toast('Lendo código da foto...');
    if (scannerRunning) await stopScanner();
    const instance = getScannerInstance();
    const decoded = await instance.scanFile(file, false);
    const value = String(decoded || '').replace(/\D/g, '');
    if (value) {
      $('#gtinInput').value = value;
      const found = findByGtin(value);
      if (found) toast('Código lido: ' + value);
      else toast('Lido: ' + value + ' (não está no CSV)');
    } else {
      toast('Nenhum código encontrado na foto');
    }
  } catch {
    toast('Não foi possível ler o código na foto');
  }
}

function syncPosterButtons(code) {
  const added = posters.some((x) => x.code === code);
  $$(`[data-poster-btn="${CSS.escape(code)}"]`).forEach((btn) => {
    btn.classList.toggle('added', added);
    btn.textContent = added ? '✓ Na lista' : '+ Adicionar placa';
  });
}

function syncAllPosterButtons() {
  const setCodes = new Set(posters.map((x) => x.code));
  $$('[data-poster-btn]').forEach((btn) => {
    const added = setCodes.has(btn.dataset.posterBtn);
    btn.classList.toggle('added', added);
    btn.textContent = added ? '✓ Na lista' : '+ Adicionar placa';
  });
}

async function addPoster(code) {
  if (posters.some((x) => x.code === code)) {
    toast('Produto já está na lista');
    return;
  }
  const p = products.find((x) => x.code === code);
  if (!p) return;

  const addedAt = new Date().toISOString();
  posters.unshift({ ...p, addedAt });
  await set('posters', posters);
  updateUI();
  syncPosterButtons(code);
  toast('Placa adicionada');

  if (sb) {
    const { error } = await sb.from('posters').upsert({
      code: p.code,
      description: p.description,
      price: p.price,
      gtins: p.gtins || [],
      department: p.department || '',
      added_at: addedAt,
    });
    if (error) {
      console.warn('Erro ao sincronizar placa:', error.message);
      toast('Aviso: placa salva só neste aparelho');
    }
  }
}

async function removePoster(code) {
  posters = posters.filter((x) => x.code !== code);
  await set('posters', posters);
  updateUI();
  syncPosterButtons(code);
  renderPosters();

  if (sb) {
    const { error } = await sb.from('posters').delete().eq('code', code);
    if (error) console.warn('Erro ao remover placa na nuvem:', error.message);
  }
}

function renderPosters() {
  const hasPosters = posters.length > 0;
  $('#clearPosters').classList.toggle('hidden', !hasPosters);
  $('#posterActions').classList.toggle('hidden', !hasPosters);
  $('#printControls').classList.toggle('hidden', !hasPosters);
  $('#whatsappBtn').classList.toggle('hidden', !hasPosters);

  $('#posterList').innerHTML =
    posters
      .map(
        (p) => `
      <div class="poster-item">
        <div class="poster-info">
          <b>${esc(p.description)}</b>
          <small>Cód. ${esc(p.code)} · ${money(p.price)}</small>
        </div>
        <button class="btn-remove" aria-label="Remover placa" onclick="removePoster('${esc(p.code)}')">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <polyline points="3 6 5 6 21 6"/>
            <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/>
          </svg>
        </button>
      </div>
    `
      )
      .join('') ||
    `<div class="empty-state"><b>Nenhuma placa na lista</b><p>Escaneie ou busque um produto para adicionar à fila de cartazes.</p></div>`;
}

function getFilteredChanges() {
  const dept = $('#changeDeptFilter')?.value || '';
  const cat = $('#changeCatFilter')?.value || '';
  const dir = $('#changeDirFilter')?.value || '';
  const sortBy = $('#changeSort')?.value || '';
  const prodMap = new Map(products.map((p) => [p.code, p]));

  let list = changes
    .map((c) => {
      const prod = prodMap.get(c.code);
      const pctDiff = c.old > 0 ? Math.abs(((c.current - c.old) / c.old) * 100) : 0;
      return {
        ...c,
        department: c.department || prod?.department || '',
        category: c.category || prod?.category || '',
        stock: Number(prod?.stock || 0),
        pctDiff,
      };
    })
    .filter((c) => {
      if (dept && c.department !== dept) return false;
      if (cat && c.category !== cat) return false;
      if (dir === 'down' && !(c.current < c.old)) return false;
      if (dir === 'up' && !(c.current > c.old)) return false;
      return true;
    });

  if (sortBy === 'pct-desc') {
    list = [...list].sort((a, b) => b.pctDiff - a.pctDiff);
  } else if (sortBy === 'name') {
    list = [...list].sort((a, b) => a.description.localeCompare(b.description, 'pt-BR'));
  } else if (sortBy === 'stock-desc') {
    list = [...list].sort((a, b) => b.stock - a.stock);
  }

  return list;
}

function renderChanges() {
  const filtered = getFilteredChanges();
  const pending = filtered.filter((c) => !posters.some((x) => x.code === c.code));

  const batchBtn = $('#requestAllChanges');
  if (batchBtn) {
    batchBtn.classList.toggle('hidden', pending.length === 0);
    batchBtn.textContent = `+ Solicitar todas (${pending.length})`;
  }

  $('#changeList').innerHTML =
    filtered
      .map((c) => {
        const isUp = c.current > c.old;
        const pct = c.old > 0 ? Math.abs(((c.current - c.old) / c.old) * 100).toFixed(1) : null;
        const added = posters.some((x) => x.code === c.code);

        return `
          <div class="change-card">
            <b>${esc(c.description)}</b>
            <div class="product-meta">
              <span class="meta-chip">Cód. ${esc(c.code)}</span>
              ${c.department ? `<span class="meta-chip">${esc(c.department)}</span>` : ''}
              ${c.category ? `<span class="meta-chip">${esc(c.category)}</span>` : ''}
            </div>
            <div class="change-prices">
              <span class="price-old">${money(c.old)}</span>
              <span class="price-arrow">→</span>
              <span class="price-new ${isUp ? 'up' : 'down'}">${money(c.current)}</span>
              ${pct ? `<span class="change-badge ${isUp ? 'up' : 'down'}">${isUp ? '↑' : '↓'} ${pct}%</span>` : ''}
            </div>
            <button class="btn-add-poster ${added ? 'added' : ''}" data-poster-btn="${esc(c.code)}" onclick="addPoster('${esc(c.code)}')">
              ${added ? '✓ Na lista' : '+ Solicitar placa'}
            </button>
          </div>
        `;
      })
      .join('') ||
    `<div class="empty-state"><b>Nenhuma alteração de preço</b><p>Não houve diferença de preço para este filtro na última importação.</p></div>`;
}

async function requestAllChanges() {
  const filtered = getFilteredChanges();
  const prodMap = new Map(products.map((p) => [p.code, p]));
  const existing = new Set(posters.map((x) => x.code));
  const nowIso = new Date().toISOString();
  const toAdd = [];

  for (const c of filtered) {
    if (existing.has(c.code)) continue;
    const p = prodMap.get(c.code) || {
      code: c.code,
      description: c.description,
      price: c.current,
      gtins: [],
      department: c.department || '',
    };
    toAdd.push({ ...p, addedAt: nowIso });
    existing.add(c.code);
  }

  if (!toAdd.length) {
    toast('Todas já estão na lista');
    return;
  }

  posters = [...toAdd, ...posters];
  await set('posters', posters);
  updateUI();
  renderChanges();
  toast(`${toAdd.length} placa${toAdd.length > 1 ? 's' : ''} adicionada${toAdd.length > 1 ? 's' : ''}!`);

  if (sb) {
    const rows = toAdd.map((p) => ({
      code: p.code,
      description: p.description,
      price: p.price,
      gtins: p.gtins || [],
      department: p.department || '',
      added_at: p.addedAt,
    }));
    const { error } = await sb.from('posters').upsert(rows);
    if (error) console.warn('Erro ao solicitar lote na nuvem:', error.message);
  }
}

function updateUI() {
  get('updatedAt').then((v) => {
    const base = $('#baseInfo');
    const txt = base.querySelector('.status-text');
    if (v) {
      base.classList.add('has-data');
      txt.textContent = `Base: ${new Date(v).toLocaleString('pt-BR')}`;
    } else {
      base.classList.remove('has-data');
      txt.textContent = 'Nenhuma base importada';
    }
  });

  gtinCount = new Set(products.flatMap((p) => p.gtins || [])).size;

  $('#sProducts').textContent = products.length.toLocaleString('pt-BR');
  $('#sGtins').textContent = gtinCount.toLocaleString('pt-BR');
  $('#sPosters').textContent = posters.length;
  $('#posterCount').textContent = posters.length;
  $('#sChanged').textContent = changes.length;
  $('#changeCount').textContent = changes.length;

  const posterBadge = $('#navPosterBadge');
  posterBadge.textContent = posters.length > 99 ? '99+' : posters.length;
  posterBadge.classList.toggle('hidden', posters.length === 0);

  const changeBadge = $('#navChangeBadge');
  changeBadge.textContent = changes.length > 99 ? '99+' : changes.length;
  changeBadge.classList.toggle('hidden', changes.length === 0);

  populateFilters();
}

function splitPriceParts(v) {
  const num = Number(v || 0);
  const [intRaw, dec] = num.toFixed(2).split('.');
  const intFmt = Number(intRaw).toLocaleString('pt-BR');
  return { intPart: intFmt, decPart: dec };
}

function printPosters() {
  if (!posters.length) {
    toast('Adicione placas antes de imprimir');
    return;
  }
  const fmt = $('#printFormat')?.value || 'a4';
  const tag = $('#printTag')?.value || 'OFERTA';
  const theme = $('#printTheme')?.value || 'red';
  const showOld = $('#printShowOldPrice')?.checked !== false;
  const changeMap = new Map(changes.map((c) => [c.code, c]));

  const sheet = $('#printSheet');
  sheet.className = `print-sheet fmt-${fmt} theme-${theme}`;
  sheet.innerHTML = posters
    .map((p) => {
      const { intPart, decPart } = splitPriceParts(p.price);
      const ch = changeMap.get(p.code);
      const hasDrop = showOld && ch && ch.old > p.price;
      return `
      <article class="poster-print-card">
        <div class="ppc-header">★ ${esc(tag)} ★</div>
        <div class="ppc-body">
          <div class="ppc-desc">${esc(p.description)}</div>
          ${hasDrop ? `<div class="ppc-old">DE ${money(ch.old)} POR</div>` : ''}
          <div class="ppc-price-pill">
            <div class="ppc-price-box">
              <span class="ppc-currency">R$</span>
              <span class="ppc-int">${intPart}</span>
              <span class="ppc-dec">,${decPart}</span>
            </div>
          </div>
        </div>
        <div class="ppc-footer">
          <span>CÓD. ${esc(p.code)}</span>
          ${p.gtins?.[0] ? `<span>GTIN ${esc(p.gtins[0])}</span>` : ''}
        </div>
      </article>
    `;
    })
    .join('');
  window.print();
}

function buildZplLabels() {
  const tag = ($('#printTag')?.value || 'OFERTA').slice(0, 18);
  return posters
    .map((p) => {
      const desc = String(p.description || '')
        .replace(/[\^~]/g, ' ')
        .slice(0, 38);
      const priceStr = money(p.price).replace(/\s/g, ' ');
      const barcode = String(p.gtins?.[0] || p.code || '').replace(/[^\dA-Za-z]/g, '');
      return [
        '^XA',
        '^CI28',
        '^PW480',
        '^LL320',
        `^FO24,18^GB432,38,38^FS`,
        `^FO24,26^FR^A0N,24,24^FB432,1,0,C^FD${tag}^FS`,
        `^FO20,72^A0N,24,24^FB440,2,4,C^FD${desc}^FS`,
        `^FO20,136^A0N,58,58^FB440,1,0,C^FD${priceStr}^FS`,
        barcode
          ? `^FO90,210^BY2,2,48^BCN,48,N,N,N^FD${barcode}^FS`
          : '',
        `^FO20,278^A0N,20,20^FB440,1,0,C^FDCOD. ${p.code}${p.gtins?.[0] ? '  GTIN ' + p.gtins[0] : ''}^FS`,
        '^XZ',
      ]
        .filter(Boolean)
        .join('\n');
    })
    .join('\n');
}

async function printZebraZpl() {
  if (!posters.length) {
    toast('Adicione placas antes de imprimir');
    return;
  }
  const zpl = buildZplLabels();
  try {
    const devRes = await fetch('http://127.0.0.1:9100/default?type=printer');
    if (!devRes.ok) throw new Error('Zebra Browser Print indisponível');
    const device = await devRes.json();
    const writeRes = await fetch('http://127.0.0.1:9100/write', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ device, data: zpl }),
    });
    if (!writeRes.ok) throw new Error('Falha ao enviar para ZT230');
    toast(`Enviado para Zebra (${posters.length} etiquetas)`);
  } catch {
    download('etiquetas-zebra.zpl', zpl, 'text/plain');
    toast('Arquivo .zpl baixado (ou instale Zebra Browser Print)');
  }
}

function toast(t) {
  const e = $('#toast');
  e.textContent = t;
  e.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => e.classList.remove('show'), 2000);
}

function download(name, content, type = 'text/plain') {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([content], { type }));
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

async function init() {
  await openDB();
  products = (await get('products')) || [];
  posters = (await get('posters')) || [];
  changes = (await get('changes')) || [];
  newCount = (await get('newCount')) || 0;

  updateUI();

  $$('[data-go]').forEach((b) => (b.onclick = () => go(b.dataset.go)));
  $('#csvInput').onchange = (e) => e.target.files[0] && importFile(e.target.files[0]);

  $('#searchInput').oninput = search;
  $('#clearSearch').onclick = () => {
    $('#searchInput').value = '';
    search();
    $('#searchInput').focus();
  };

  const SpeechRec = window.SpeechRecognition || window.webkitSpeechRecognition;
  const voiceBtn = $('#voiceSearchBtn');
  if (!SpeechRec && voiceBtn) {
    voiceBtn.hidden = true;
  } else if (SpeechRec && voiceBtn) {
    let rec = null;
    let listening = false;
    voiceBtn.onclick = () => {
      if (listening && rec) {
        rec.stop();
        return;
      }
      rec = new SpeechRec();
      rec.lang = 'pt-BR';
      rec.interimResults = true;
      rec.maxAlternatives = 1;
      listening = true;
      voiceBtn.classList.add('listening');
      toast('Ouvindo... fale o produto');

      rec.onresult = (e) => {
        const transcript = Array.from(e.results)
          .map((r) => r[0].transcript)
          .join(' ')
          .trim();
        $('#searchInput').value = transcript;
        search();
      };
      rec.onerror = () => {
        listening = false;
        voiceBtn.classList.remove('listening');
        toast('Não foi possível usar o microfone');
      };
      rec.onend = () => {
        listening = false;
        voiceBtn.classList.remove('listening');
      };
      rec.start();
    };
  }

  $('#continuousScan').checked = localStorage.getItem('continuousScan') === '1';
  $('#continuousScan').onchange = (e) =>
    localStorage.setItem('continuousScan', e.target.checked ? '1' : '0');

  $('#autoAddPoster').checked = localStorage.getItem('autoAddPoster') === '1';
  $('#autoAddPoster').onchange = (e) =>
    localStorage.setItem('autoAddPoster', e.target.checked ? '1' : '0');

  $('#toggleCamera').onclick = () => (scannerRunning ? stopScanner() : startScanner());

  $('#torchBtn').onclick = async () => {
    if (!scannerRunning || !html5QrCode) return;
    try {
      torchOn = !torchOn;
      await html5QrCode.applyVideoConstraints({ advanced: [{ torch: torchOn }] });
      $('#torchBtn').classList.toggle('active', torchOn);
    } catch {
      torchOn = false;
      toast('Lanterna indisponível neste aparelho');
    }
  };

  $('#zoomBtn').onclick = async () => {
    if (!scannerRunning || !html5QrCode || zoomLevels.length < 2) return;
    zoomIdx = (zoomIdx + 1) % zoomLevels.length;
    const z = zoomLevels[zoomIdx];
    try {
      await html5QrCode.applyVideoConstraints({ advanced: [{ zoom: z }] });
      $('#zoomBtn').querySelector('span').textContent = z + 'x';
      $('#zoomBtn').classList.toggle('active', z > 1);
    } catch {
      toast('Zoom indisponível');
    }
  };

  $('#switchCamBtn').onclick = async () => {
    if (backCameras.length <= 1) return;
    cameraIndex = (cameraIndex + 1) % backCameras.length;
    await stopScanner();
    await startScanner(backCameras[cameraIndex].id);
  };

  $('#scanFileInput').onchange = (e) => {
    const file = e.target.files?.[0];
    if (file) scanFromPhoto(file);
    e.target.value = '';
  };

  $('#gtinSearch').onclick = () => findByGtin($('#gtinInput').value);
  $('#gtinInput').onkeydown = (e) => {
    if (e.key === 'Enter') findByGtin(e.target.value);
  };

  $('#copyCodes').onclick = async () => {
    try {
      await navigator.clipboard.writeText(posters.map((p) => p.code).join(','));
      toast('Códigos copiados por vírgula');
    } catch {
      toast('Não foi possível copiar');
    }
  };

  $('#exportTxt').onclick = () =>
    download('placas.txt', posters.map((p) => `${p.code}\t${p.description}\t${money(p.price)}`).join('\n'));

  $('#exportCsv').onclick = () =>
    download(
      'placas.csv',
      'PRO_COD;PRO_DESC;GTIN;VENDA\n' +
        posters
          .map(
            (p) =>
              `${p.code};"${p.description.replace(/"/g, '""')}";${p.gtins?.[0] || ''};${p.price.toFixed(2).replace('.', ',')}`
          )
          .join('\n'),
      'text/csv'
    );

  $('#printPostersBtn').onclick = printPosters;
  $('#printZplBtn').onclick = printZebraZpl;

  $('#whatsappBtn').onclick = () => {
    if (!posters.length) {
      toast('Adicione placas antes de enviar');
      return;
    }
    const lines = posters.map(
      (p) => `• *${p.description}*\n  Cód: ${p.code} | Preço: ${money(p.price)}`
    );
    const codes = posters.map((p) => p.code).join(',');
    const msg = `*Solicitação de Cartazes (${posters.length})*\n\n${lines.join('\n\n')}\n\nCódigos: ${codes}`;
    const url = `https://wa.me/5552984512195?text=${encodeURIComponent(msg)}`;
    window.open(url, '_blank', 'noopener');
  };

  $('#clearPosters').onclick = async () => {
    if (confirm('Limpar toda a lista de placas?')) {
      posters = [];
      await set('posters', posters);
      updateUI();
      renderPosters();
      if (sb) {
        sb.from('posters').delete().neq('code', '').then(({ error }) => {
          if (error) console.warn('Erro ao limpar placas na nuvem:', error.message);
        });
      }
    }
  };

  $('#searchDeptFilter').onchange = () => {
    populateFilters();
    search();
  };
  $('#searchCatFilter').onchange = search;
  $('#searchInStock').onchange = search;
  $('#searchLowMargin').onchange = search;
  $('#searchTurnoverFilter').onchange = search;
  $('#searchSort').onchange = search;
  $('#changeDeptFilter').onchange = () => {
    populateFilters();
    renderChanges();
  };
  $('#changeCatFilter').onchange = renderChanges;
  $('#changeDirFilter').onchange = renderChanges;
  $('#changeSort').onchange = renderChanges;
  $('#requestAllChanges').onclick = requestAllChanges;

  $('#themeToggle').onclick = () => {
    const isDark = document.documentElement.getAttribute('data-theme') === 'dark';
    const next = isDark ? 'light' : 'dark';
    if (next === 'dark') {
      document.documentElement.setAttribute('data-theme', 'dark');
    } else {
      document.documentElement.removeAttribute('data-theme');
    }
    localStorage.setItem('theme', next);
  };

  initCloud();

  if ('serviceWorker' in navigator) {
    const hadController = Boolean(navigator.serviceWorker.controller);
    navigator.serviceWorker
      .register('./sw.js', { updateViaCache: 'none' })
      .then((reg) => {
        reg.update().catch(() => {});
        window.addEventListener('focus', () => reg.update().catch(() => {}));
      })
      .catch(() => {});

    let reloading = false;
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (hadController && !reloading) {
        reloading = true;
        window.location.reload();
      }
    });
  }

  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    deferredPrompt = e;
    $('#installBtn').hidden = false;
  });

  $('#installBtn').onclick = async () => {
    if (deferredPrompt) {
      deferredPrompt.prompt();
      await deferredPrompt.userChoice;
      deferredPrompt = null;
      $('#installBtn').hidden = true;
    }
  };

  const triggerSync = () => {
    if (sb && navigator.onLine && !document.hidden) syncFromCloud(false);
  };

  document.addEventListener('visibilitychange', () => {
    if (document.hidden) stopScanner();
    else triggerSync();
  });
  window.addEventListener('focus', triggerSync);
  window.addEventListener('pageshow', triggerSync);
  window.addEventListener('online', () => {
    triggerSync();
    subscribeRealtime();
  });
  setInterval(triggerSync, 8000);
}

init();


// --- Integração Supabase (Base + Placas na Nuvem) ---

function getSbConfig() {
  const cfg = window.APP_CONFIG || {};
  const url = (cfg.SUPABASE_URL || localStorage.getItem('sb_url') || '').trim();
  const key = (cfg.SUPABASE_ANON_KEY || localStorage.getItem('sb_key') || '').trim();
  return { url, key };
}

function updateCloudUI(forceShowConfig = false) {
  const { url, key } = getSbConfig();
  const hasConfig = Boolean(url && key);

  const cloudBtn = $('#cloudBtn');
  const cloudBtnText = $('#cloudBtnText');
  cloudBtn.classList.toggle('connected', Boolean(sb));
  cloudBtnText.textContent = sb ? 'Nuvem' : 'Configurar';

  $('#sbUrl').value = url;
  $('#sbKey').value = key;

  const configBox = $('#cloudConfigBox');
  const connectedBox = $('#cloudConnectedBox');

  if (!hasConfig || forceShowConfig) {
    configBox.classList.remove('hidden');
    connectedBox.classList.add('hidden');
  } else {
    configBox.classList.add('hidden');
    connectedBox.classList.remove('hidden');
  }
}

async function pushCatalogToCloud(updatedAt) {
  if (!sb) return;
  try {
    toast('Enviando base para a nuvem...');
    const payload = new Blob([JSON.stringify(products)], { type: 'application/json' });

    const { error: uploadErr } = await sb.storage
      .from('catalog')
      .upload('products.json', payload, {
        upsert: true,
        cacheControl: '0',
        contentType: 'application/json',
      });
    if (uploadErr) throw uploadErr;

    const { error: metaErr } = await sb.from('catalog_meta').upsert({
      id: 'default',
      products_count: products.length,
      gtins_count: gtinCount,
      new_count: newCount,
      changes,
      updated_at: updatedAt,
    });
    if (metaErr) throw metaErr;

    $('#cloudSyncMeta').textContent = `Enviado em ${new Date(updatedAt).toLocaleString('pt-BR')}`;
    toast('Base salva na nuvem!');
  } catch (e) {
    console.error('Erro ao enviar base para Supabase:', e);
    toast('Salvo localmente (erro ao enviar à nuvem)');
  }
}

async function syncFromCloud(showFeedback = false) {
  if (!sb || syncingCloud) return;
  syncingCloud = true;
  try {
    const localUpdatedAt = await get('updatedAt');

    const { data: meta, error: metaErr } = await sb
      .from('catalog_meta')
      .select('*')
      .eq('id', 'default')
      .maybeSingle();

    if (metaErr) throw metaErr;

    let catalogUpdated = false;
    const isNewerCatalog =
      meta && (!localUpdatedAt || !products.length || meta.updated_at !== localUpdatedAt);

    if (isNewerCatalog) {
      let parsed = null;
      const { data: signed } = await sb.storage
        .from('catalog')
        .createSignedUrl('products.json', 60);

      if (signed?.signedUrl) {
        const res = await fetch(`${signed.signedUrl}&cb=${Date.now()}`, { cache: 'no-store' });
        if (res.ok) parsed = await res.json();
      }

      if (!parsed) {
        const { data: fileBlob, error: dlErr } = await sb.storage
          .from('catalog')
          .download('products.json');
        if (dlErr) throw dlErr;
        parsed = JSON.parse(await fileBlob.text());
      }

      if (Array.isArray(parsed)) {
        products = parsed;
        changes = Array.isArray(meta.changes) ? meta.changes : [];
        newCount = meta.new_count || 0;
        await Promise.all([
          set('products', products),
          set('changes', changes),
          set('newCount', newCount),
          set('updatedAt', meta.updated_at),
        ]);
        catalogUpdated = true;
      }
    }

    const { data: cloudPosters, error: postersErr } = await sb
      .from('posters')
      .select('*')
      .order('added_at', { ascending: false });

    if (!postersErr && Array.isArray(cloudPosters)) {
      posters = cloudPosters.map((p) => ({
        code: p.code,
        description: p.description,
        price: Number(p.price || 0),
        gtins: Array.isArray(p.gtins) ? p.gtins : [],
        department: p.department || '',
        addedAt: p.added_at,
      }));
      await set('posters', posters);
    }

    updateUI();
    syncAllPosterButtons();
    if ($('#search').classList.contains('active')) search();
    if ($('#posters').classList.contains('active')) renderPosters();
    if ($('#changes').classList.contains('active')) renderChanges();

    const syncLabel = meta?.updated_at
      ? `Última base: ${new Date(meta.updated_at).toLocaleString('pt-BR')}`
      : 'Sincronizado com a nuvem';
    $('#cloudSyncMeta').textContent = syncLabel;

    if (showFeedback || catalogUpdated) {
      toast(catalogUpdated ? 'Base atualizada da nuvem!' : 'Tudo sincronizado!');
    }
  } catch (e) {
    console.warn('Falha na sincronização:', e);
    if (showFeedback) toast('Erro ao sincronizar: ' + (e.message || 'verifique a conexão'));
  } finally {
    syncingCloud = false;
  }
}

let rtChannel = null;
let rtTimer = null;

function subscribeRealtime() {
  if (!sb) return;
  if (rtChannel) sb.removeChannel(rtChannel);
  rtChannel = sb
    .channel('store-sync')
    .on('postgres_changes', { event: '*', schema: 'public', table: 'catalog_meta' }, () => {
      clearTimeout(rtTimer);
      rtTimer = setTimeout(() => syncFromCloud(false), 400);
    })
    .on('postgres_changes', { event: '*', schema: 'public', table: 'posters' }, () => {
      clearTimeout(rtTimer);
      rtTimer = setTimeout(() => syncFromCloud(false), 400);
    })
    .subscribe();
}

function connectSupabaseClient() {
  const { url, key } = getSbConfig();
  if (!url || !key || !window.supabase?.createClient) {
    sb = null;
    updateCloudUI();
    return;
  }

  sb = window.supabase.createClient(url, key);
  updateCloudUI();
  syncFromCloud(false);
  subscribeRealtime();
}

function initCloud() {
  const modal = $('#cloudModal');
  $('#cloudBtn').onclick = () => {
    updateCloudUI();
    modal.classList.remove('hidden');
  };
  $('#closeCloudModal').onclick = () => modal.classList.add('hidden');
  modal.onclick = (e) => {
    if (e.target === modal) modal.classList.add('hidden');
  };

  $('#saveSbConfig').onclick = () => {
    const url = $('#sbUrl').value.trim();
    const key = $('#sbKey').value.trim();
    if (!url.startsWith('http') || key.length < 20) {
      toast('Informe URL e Anon Key válidas');
      return;
    }
    localStorage.setItem('sb_url', url);
    localStorage.setItem('sb_key', key);
    connectSupabaseClient();
    toast('Conexão salva!');
  };

  $('#editConfigToggle').onclick = () => updateCloudUI(true);
  $('#syncNowBtn').onclick = () => syncFromCloud(true);

  connectSupabaseClient();
}
