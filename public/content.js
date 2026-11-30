// Burbuja "Preguntar a Hanzo" al seleccionar texto en una página.
// Solo lee la selección para mostrar la burbuja; el texto se envía a Hanzo únicamente si pulsas la burbuja.
(() => {
  if (window.__hanzoBubble) return;
  window.__hanzoBubble = true;

  // Mismos sitios donde Hanzo nunca actúa (banca y pagos): aquí la burbuja no aparece
  if (/(bank|banco|paypal|stripe|binance|coinbase|wise\.com|pichincha|produbanco|bolivariano|payphone|datafast|kushki|(^|\.)pay\.|checkout)/i.test(location.hostname)) return;

  const host = document.createElement('hanzo-bubble');
  host.style.cssText = 'all:initial;position:fixed;z-index:2147483647;left:0;top:0;display:none;';
  const root = host.attachShadow({ mode: 'closed' });
  root.innerHTML =
    '<style>' +
    '.w{position:relative;display:block;animation:in .14s ease-out}.w.dn{animation-name:ind}' +
    '@keyframes in{from{opacity:0;transform:translateY(4px)}to{opacity:1;transform:none}}' +
    '@keyframes ind{from{opacity:0;transform:translateY(-4px)}to{opacity:1;transform:none}}' +
    '.ar{position:absolute;left:var(--ax,50%);width:10px;height:10px;margin-left:-5px;background:#1E3A5F;transform:rotate(45deg);border-radius:2px;bottom:-4px}' +
    '.w.dn .ar{bottom:auto;top:-4px}' +
    'button{all:initial;position:relative;display:flex;align-items:center;gap:6px;cursor:pointer;box-sizing:border-box;height:30px;padding:0 12px 0 9px;' +
    'border-radius:999px;background:#1E3A5F;color:#fff;font:600 12.5px/1 system-ui,-apple-system,Segoe UI,sans-serif;' +
    'box-shadow:0 6px 18px rgba(15,28,58,.35),0 1px 3px rgba(15,28,58,.25);white-space:nowrap;user-select:none}' +
    'button:hover{background:#2c5282}button:focus-visible{outline:2px solid #96b8ee;outline-offset:2px}' +
    '.row{display:flex;gap:6px}button.dt{background:#0f766e}button.dt:hover{background:#0d5f59}button.off{display:none}' +
    '</style>' +
    '<div class="w"><span class="ar"></span><div class="row"><button type="button" aria-label="Preguntar a Hanzo">' +
    '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="#fff" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
    '<path d="M12 8V4H8"/><rect width="16" height="12" x="4" y="8" rx="2"/><path d="M2 14h2"/><path d="M20 14h2"/><path d="M15 13v2"/><path d="M9 13v2"/></svg>' +
    '<span>Preguntar a Hanzo</span></button>' +
    '<button type="button" class="dt off" aria-label="Usar este dato en Hanzo"><span class="dl">Usar dato</span></button></div></div>';
  const btn = root.querySelector('button');
  const btnData = root.querySelector('button.dt');
  const dataLabel = root.querySelector('.dl');
  const row = root.querySelector('.row');
  const wrap = root.querySelector('.w');
  let current = '';
  let dataKind = '';

  // Datos de operaciones de Ecuador que se reconocen por su forma (el panel los valida con sus dígitos verificadores)
  const detectar = (t) => {
    if (t.length > 80) return '';
    if (/^\d{3}-\d{4}-\d{2}-\d{6,8}$/.test(t)) return 'DAI';
    if (/^\$\s?(\d{1,3}(?:[.,]\d{3})+(?:[.,]\d{1,2})?|\d+(?:[.,]\d{1,2})?)$/.test(t)) return 'monto';
    if (/^[\d\s.\-]+$/.test(t)) {
      const d = t.replace(/[\s.\-]/g, '');
      if (/^\d{49}$/.test(d)) return 'clave de acceso';
      if (/^\d{13}$/.test(d)) return 'RUC';
    }
    return '';
  };

  const hide = () => {
    host.style.display = 'none';
    current = '';
    dataKind = '';
  };

  const show = () => {
    const sel = window.getSelection();
    if (!sel || sel.rangeCount === 0 || sel.isCollapsed) return hide();
    // Nunca sobre campos de contraseña
    const a = sel.anchorNode && (sel.anchorNode.nodeType === 1 ? sel.anchorNode : sel.anchorNode.parentElement);
    if (a && a.closest && a.closest('input[type=password]')) return hide();
    const text = sel.toString().replace(/\s+/g, ' ').trim();
    if (text.length < 2) return hide();
    const rect = sel.getRangeAt(0).getBoundingClientRect();
    if (!rect || (rect.width === 0 && rect.height === 0)) return hide();
    current = text.slice(0, 1000);
    dataKind = detectar(text);
    btnData.classList.toggle('off', !dataKind);
    if (dataKind) dataLabel.textContent = 'Usar ' + dataKind;
    if (!host.isConnected) document.documentElement.appendChild(host);
    host.style.display = 'block';
    const w = row.offsetWidth || btn.offsetWidth || 160;
    const h = btn.offsetHeight || 30;
    const gap = 12;
    // Primera línea real de la selección (se ignoran rectángulos vacíos o de bloques enteros)
    const list = Array.prototype.slice.call(sel.getRangeAt(0).getClientRects()).filter((r) => r.width > 1 && r.height > 1 && r.height < 120);
    const first = list.length ? list[0] : rect;
    const cx = first.left + Math.min(first.width, 140) / 2;
    const left = Math.min(Math.max(10, cx - w / 2), Math.max(10, window.innerWidth - w - 10));
    let top = first.top - h - gap;
    const below = top < 10;
    if (below) top = Math.min(rect.bottom + gap, Math.max(10, window.innerHeight - h - 10));
    wrap.classList.toggle('dn', below);
    wrap.style.setProperty('--ax', Math.round(Math.min(Math.max(18, cx - left), w - 18)) + 'px');
    host.style.left = Math.round(left) + 'px';
    host.style.top = Math.round(top) + 'px';
  };

  let timer;
  const schedule = () => {
    clearTimeout(timer);
    timer = setTimeout(safeShow, 30);
  };

  const safeShow = () => { try { show(); } catch (e) { hide(); } };
  document.addEventListener('mouseup', (e) => {
    if (e.composedPath && e.composedPath().indexOf(host) >= 0) return;
    schedule();
  }, true);
  document.addEventListener('keyup', (e) => {
    if (e.shiftKey || e.key === 'Shift') schedule();
    else if (e.key === 'Escape') hide();
  }, true);
  document.addEventListener('mousedown', (e) => {
    if (e.composedPath && e.composedPath().indexOf(host) >= 0) return;
    hide();
  }, true);
  document.addEventListener('scroll', hide, true);
  window.addEventListener('resize', hide);

  // mousedown dentro de la burbuja no debe borrar la selección
  btn.addEventListener('mousedown', (e) => e.preventDefault());
  btnData.addEventListener('mousedown', (e) => e.preventDefault());
  btnData.addEventListener('click', () => {
    const text = current;
    const ok = dataKind;
    hide();
    if (!text || !ok) return;
    try {
      try { chrome.runtime.sendMessage({ type: 'hanzo-data', text }).catch(() => {}); } catch (e) { /* extensión recargada */ }
    } catch (e) {
      /* la extensión se recargó: hay que recargar la página */
    }
  });
  btn.addEventListener('click', () => {
    const text = current;
    hide();
    if (!text) return;
    try {
      try { chrome.runtime.sendMessage({ type: 'hanzo-ask', text }).catch(() => {}); } catch (e) { /* extensión recargada */ }
    } catch (e) {
      /* la extensión se recargó: hay que recargar la página */
    }
  });
})();
