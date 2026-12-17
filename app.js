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
          old: prev.price,
          current: p.price,
        });
      }
    }

    products = incoming;
    gtinCount = new Set(products.flatMap((p) => p.gtins || [])).size;

    await Promise.all([
      set('products', products),
      set('changes', changes),
      set('newCount', newCount),
      set('updatedAt', new Date().toISOString()),
    ]);

    updateUI();
    const banner = $('#importResult');
    banner.classList.remove('hidden');
    banner.innerHTML = `
      <b>Importação concluída</b>
      <p><strong>${products.length.toLocaleString('pt-BR')}</strong> produtos únicos · <strong>${gtinCount.toLocaleString('pt-BR')}</strong> GTINs · ${newCount} novos · ${changes.length} preços alterados</p>
    `;
    toast('Base atualizada!');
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

function productCard(p) {
  const added = posters.some((x) => x.code === p.code);
  const gtinLabel = p.gtins?.length
    ? `<span class="meta-chip">GTIN ${esc(p.gtins[0])}${p.gtins.length > 1 ? ` +${p.gtins.length - 1}` : ''}</span>`
    : '';

  return `
    <article class="product-card" data-code="${esc(p.code)}">
      <div class="product-top">
        <h3>${esc(p.description)}</h3>
      </div>
      <div class="product-meta">
        <span class="meta-chip">Cód. ${esc(p.code)}</span>
        <span class="meta-chip">${esc(p.department || 'Sem departamento')}</span>
        ${p.category ? `<span class="meta-chip">${esc(p.category)}</span>` : ''}
        <span class="meta-chip">Estoque: ${p.stock.toLocaleString('pt-BR')}</span>
        ${gtinLabel}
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

function search() {
  const input = $('#searchInput');
  const q = input.value.trim().toLocaleLowerCase('pt-BR');
  $('#clearSearch').hidden = !input.value.length;

  if (q.length < 2) {
    $('#results').innerHTML = '';
    $('#searchHint').classList.remove('hidden');
    return;
  }

  $('#searchHint').classList.add('hidden');
  const found = products
    .filter(
      (p) =>
        p.code.toLowerCase().includes(q) ||
        p.description.toLocaleLowerCase('pt-BR').includes(q) ||
        (p.gtins || []).some((g) => g.includes(q))
    )
    .slice(0, 30);

  $('#results').innerHTML =
    found.map(productCard).join('') ||
    `<div class="empty-state"><b>Nenhum produto encontrado</b><p>Tente outro nome, código interno ou GTIN.</p></div>`;
}

function findByGtin(gtin) {
  const g = String(gtin).replace(/\D/g, '');
  if (!g) return 0;

  const found = products.filter((p) => (p.gtins || []).includes(g));
  $('#scanResult').innerHTML = found.length
    ? `${found.length > 1 ? '<div class="warning-banner">Este GTIN está ligado a mais de um produto. Escolha o correto.</div>' : ''}${found.map(productCard).join('')}`
    : `<div class="empty-state"><b>GTIN não encontrado</b><p>Código ${esc(g)} não localizado. Confira se a base CSV está atualizada.</p></div>`;

  if (found.length) navigator.vibrate?.(80);
  return found.length;
}

async function startScanner() {
  if (!products.length) {
    alert('Importe o CSV atualizado primeiro.');
    return;
  }
  if (!window.Html5Qrcode) {
    alert('O leitor de câmera não carregou. Verifique sua internet e atualize a página.');
    return;
  }

  try {
    html5QrCode = html5QrCode || new Html5Qrcode('reader', { verbose: false });
    const formats = [
      Html5QrcodeSupportedFormats.EAN_13,
      Html5QrcodeSupportedFormats.EAN_8,
      Html5QrcodeSupportedFormats.UPC_A,
      Html5QrcodeSupportedFormats.UPC_E,
      Html5QrcodeSupportedFormats.CODE_128,
      Html5QrcodeSupportedFormats.ITF,
    ];
    const width = Math.min(window.innerWidth - 64, 520);
    const qrWidth = Math.max(240, Math.min(width - 30, 380));

    await html5QrCode.start(
      { facingMode: 'environment' },
      {
        fps: 12,
        qrbox: { width: qrWidth, height: 150 },
        aspectRatio: 1.777778,
        formatsToSupport: formats,
        disableFlip: false,
      },
      onScanSuccess,
      () => {}
    );

    scannerRunning = true;
    $('#scannerPlaceholder').hidden = true;
    const toggle = $('#toggleCamera');
    toggle.classList.add('running');
    toggle.querySelector('span').textContent = 'Parar câmera';

    const st = $('#cameraStatus');
    st.classList.add('ready');
    st.querySelector('b').textContent = 'Câmera ativa';
    st.querySelector('small').textContent = 'Centralize o código de barras dentro da área de leitura.';
  } catch (e) {
    console.error(e);
    scannerRunning = false;
    alert('Não foi possível abrir a câmera. No iPhone, permita o acesso à câmera em Ajustes/Safari e tente novamente. O site precisa estar em HTTPS.');
  }
}

function onScanSuccess(decodedText) {
  const value = String(decodedText || '').replace(/\D/g, '');
  if (!value || value === lastScanned) return;
  lastScanned = value;
  setTimeout(() => (lastScanned = ''), 1800);

  $('#gtinInput').value = value;
  const found = findByGtin(value);
  if (found) {
    navigator.vibrate?.(80);
    toast('Código lido: ' + value);
    stopScanner();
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

  const ph = $('#scannerPlaceholder');
  if (ph) ph.hidden = false;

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
    st.querySelector('small').textContent = 'EAN/GTIN será identificado sem precisar digitar.';
  }
}

function syncPosterButtons(code) {
  const added = posters.some((x) => x.code === code);
  $$(`[data-poster-btn="${CSS.escape(code)}"]`).forEach((btn) => {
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

  posters.unshift({ ...p, addedAt: new Date().toISOString() });
  await set('posters', posters);
  updateUI();
  syncPosterButtons(code);
  toast('Placa adicionada');
}

async function removePoster(code) {
  posters = posters.filter((x) => x.code !== code);
  await set('posters', posters);
  updateUI();
  syncPosterButtons(code);
  renderPosters();
}

function renderPosters() {
  const hasPosters = posters.length > 0;
  $('#clearPosters').classList.toggle('hidden', !hasPosters);
  $('#posterActions').classList.toggle('hidden', !hasPosters);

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

function renderChanges() {
  $('#changeList').innerHTML =
    changes
      .map((c) => {
        const isUp = c.current > c.old;
        const pct = c.old > 0 ? Math.abs(((c.current - c.old) / c.old) * 100).toFixed(1) : null;
        const added = posters.some((x) => x.code === c.code);

        return `
          <div class="change-card">
            <b>${esc(c.description)}</b>
            <div class="product-meta">
              <span class="meta-chip">Cód. ${esc(c.code)}</span>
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
    `<div class="empty-state"><b>Nenhuma alteração de preço</b><p>Não houve diferença de preço na última importação de CSV.</p></div>`;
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

  $('#toggleCamera').onclick = () => (scannerRunning ? stopScanner() : startScanner());
  $('#gtinSearch').onclick = () => findByGtin($('#gtinInput').value);
  $('#gtinInput').onkeydown = (e) => {
    if (e.key === 'Enter') findByGtin(e.target.value);
  };

  $('#copyCodes').onclick = async () => {
    try {
      await navigator.clipboard.writeText(posters.map((p) => p.code).join('\n'));
      toast('Códigos copiados');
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

  $('#clearPosters').onclick = async () => {
    if (confirm('Limpar toda a lista de placas?')) {
      posters = [];
      await set('posters', posters);
      updateUI();
      renderPosters();
    }
  };

  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('./sw.js').catch(() => {});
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

  document.addEventListener('visibilitychange', () => {
    if (document.hidden) stopScanner();
  });
}

init();
