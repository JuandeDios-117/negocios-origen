const socket = io();
const LOG_CHANNEL_KEYS = [
  'negocio_creado', 'negocio_entregado', 'negocio_editado', 'negocio_renovado',
  'negocio_liberado', 'negocio_expirado', 'jefe_anadido', 'jefe_retirado',
  'subusuario_anadido', 'subusuario_retirado', 'subjefe_ascendido', 'subjefe_degradado'
];

// No persistir sesión: al abrir o recargar la página siempre pide iniciar sesión
try { localStorage.removeItem('negocios_token'); } catch {}

let token = null;
let currentUser = null;
let destinations = { canAccessAdmin: false, adminRole: 'pendiente', businesses: [] };
let config = null;
let activePortal = null;
let activeBizId = null;

let businesses = [];
let encargadosList = [];
let discordRolesList = [];
let reportsList = [];
let adminEventsList = [];
let eventsChannelId = '';
let usersList = [];
let auditList = [];
let bizFilter = 'todos';
let bizPage = 1;
let bizPageSize = 12;
let eventFilter = 'todos';
let modalWorkers = [];
let assignPage = 1;
const ASSIGN_PAGE_SIZE = 10;

let bannerState = { type: 'info', title: '', message: '', active: false };
let logChannels = Object.fromEntries(LOG_CHANNEL_KEYS.map((k) => [k, '']));

let bpOverview = null;
let bpItems = [];
let bpSales = [];
let bpEvents = [];
let bpTeam = { owner: {}, jefe: {}, subboss: {}, discord_role_id: '', members: [] };
let cart = [];
let evUploadedDataUrl = '';

const nowDate = new Date();
let calYear = nowDate.getFullYear();
let calMonth = nowDate.getMonth();

// Lee el token que regresa Discord (?token= o #token=) y limpia la URL
(function checkUrlAuth() {
  const params = new URLSearchParams(window.location.search);
  const queryToken = (params.get('token') || '').trim();
  const hashToken = window.location.hash.startsWith('#token=')
    ? window.location.hash.replace('#token=', '').trim()
    : '';

  if (queryToken) token = queryToken;
  else if (hashToken) token = hashToken;

  if (params.get('auth_error')) {
    showAuthError(params.get('auth_error'));
  }

  if (queryToken || hashToken || params.get('auth_error')) {
    history.replaceState(null, '', window.location.pathname);
  }
})();

function showAuthError(msg) {
  const el = document.getElementById('auth-error');
  if (!el) return;
  if (msg) {
    el.textContent = msg;
    el.classList.remove('hidden');
  } else {
    el.textContent = '';
    el.classList.add('hidden');
  }
}

function updateClockLine() {
  const el = document.getElementById('admin-clock-line');
  if (!el) return;
  const now = new Date();
  const fmt = (tz) => {
    try { return new Intl.DateTimeFormat('es-MX', { timeZone: tz, hour: '2-digit', minute: '2-digit', hour12: false }).format(now); }
    catch { return '--:--'; }
  };
  el.textContent = `MX ${fmt('America/Mexico_City')} · AR ${fmt('America/Argentina/Buenos_Aires')} · ES ${fmt('Europe/Madrid')}`;
}
updateClockLine();
setInterval(updateClockLine, 15000);

function showToast(msg) {
  const t = document.getElementById('toast');
  t.textContent = msg;
  t.classList.remove('hidden');
  clearTimeout(window._tt);
  window._tt = setTimeout(() => t.classList.add('hidden'), 4300);
}

function escapeHtml(str) {
  return String(str || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function fmtXP(n) { return `${Number(n || 0).toLocaleString('es-MX')} XP`; }
function fmtMoney(n) { return '$' + Number(n || 0).toLocaleString('es-ES'); }
function fmtDate(d) { return d ? d.slice(0, 10) : '—'; }
function fmtDateTime(dt) {
  if (!dt) return '—';
  const d = new Date(dt.includes('T') ? dt : dt.replace(' ', 'T') + 'Z');
  return isNaN(d.getTime()) ? dt : d.toLocaleString('es-MX', { dateStyle: 'short', timeStyle: 'short' });
}

function statusPill(s) {
  if (s === 'Activo') return '<span class="pill pill-green">ACTIVO</span>';
  if (s === 'Vence pronto') return '<span class="pill pill-yellow">VENCE PRONTO</span>';
  if (s === 'Expirado') return '<span class="pill pill-red">EXPIRADO</span>';
  return '<span class="pill pill-blue">DISPONIBLE</span>';
}

function applyStatusBadge(el, s) {
  if (!el) return;
  if (s === 'Activo') { el.className = 'pill pill-green'; el.textContent = 'ACTIVO'; }
  else if (s === 'Vence pronto') { el.className = 'pill pill-yellow'; el.textContent = 'VENCE PRONTO'; }
  else if (s === 'Expirado') { el.className = 'pill pill-red'; el.textContent = 'EXPIRADO'; }
  else { el.className = 'pill pill-blue'; el.textContent = 'DISPONIBLE'; }
}

function getDiscordRoleLabel(roleId) {
  if (!roleId) return '';
  const found = discordRolesList.find((r) => r.id === String(roleId));
  return found ? `@${found.name}` : `Rol: ${roleId}`;
}

// Renderizador de Markdown estilo Discord (#, ##, -#, **, *, __, ~~, >, -)
function formatDiscordInline(escaped) {
  return escaped
    .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
    .replace(/__(.+?)__/g, '<u>$1</u>')
    .replace(/~~(.+?)~~/g, '<s>$1</s>')
    .replace(/\*(.+?)\*/g, '<em>$1</em>');
}

function renderDiscordMarkdown(title, message, bizName = '') {
  const rawLines = [];
  if (title && title.trim()) rawLines.push(`# ${title.trim()}`);
  if (message && message.trim()) rawLines.push(...message.replace(/\r/g, '').split('\n'));
  if (!rawLines.length) return '<span style="color:#949ba4;">Escribe algo para ver la vista previa...</span>';

  let html = '';
  let inList = false;
  const closeList = () => { if (inList) { html += '</ul>'; inList = false; } };

  for (const line of rawLines) {
    const t = line.trimEnd();
    if (/^-\s+/.test(t)) {
      if (!inList) { html += '<ul>'; inList = true; }
      html += `<li>${formatDiscordInline(escapeHtml(t.replace(/^-\s+/, '')))}</li>`;
      continue;
    }
    closeList();
    if (/^##\s+/.test(t)) html += `<h2>${formatDiscordInline(escapeHtml(t.replace(/^##\s+/, '')))}</h2>`;
    else if (/^#\s+/.test(t)) html += `<h1>${formatDiscordInline(escapeHtml(t.replace(/^#\s+/, '')))}</h1>`;
    else if (/^-#\s+/.test(t)) html += `<div class="dc-subtext">${formatDiscordInline(escapeHtml(t.replace(/^-#\s+/, '')))}</div>`;
    else if (/^>\s+/.test(t)) html += `<blockquote>${formatDiscordInline(escapeHtml(t.replace(/^>\s+/, '')))}</blockquote>`;
    else if (t === '') html += '<div style="height:6px;"></div>';
    else html += `<p>${formatDiscordInline(escapeHtml(t))}</p>`;
  }
  closeList();

  if (bizName) html += `<div class="dc-subtext" style="margin-top:8px;">🏪 ${escapeHtml(bizName)} · Origen RP Eventos</div>`;
  return html;
}

window.copyText = (txt) => { navigator.clipboard.writeText(txt); showToast(`Copiado: ${txt}`); };
window.closeModal = (id) => document.getElementById(id).classList.add('hidden');
window.toggleCardBody = (id, btn) => {
  const h = document.getElementById(id).classList.toggle('hidden');
  if (btn) btn.textContent = h ? '⌄' : '⌃';
};

document.querySelectorAll('.modal-backdrop').forEach((bg) => {
  bg.addEventListener('click', (e) => { if (e.target === bg) bg.classList.add('hidden'); });
});

async function api(url, options = {}) {
  const headers = { 'Content-Type': 'application/json', ...(options.headers || {}) };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(url, { ...options, headers });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Error ${res.status}`);
  return data;
}

function isPrincipal() { return Boolean(currentUser && ['owner', 'principal'].includes(currentUser.role)); }

function showOnlyScreen(screenId) {
  ['screen-auth', 'screen-pending', 'screen-selector', 'screen-admin', 'screen-biz'].forEach((id) => {
    document.getElementById(id).classList.toggle('hidden', id !== screenId);
  });
}

async function init() {
  try {
    config = await api('/api/config');
    const bp = document.getElementById('admin-bot-pill');
    bp.className = config.botConfigured ? 'pill pill-green' : 'pill pill-yellow';
    bp.textContent = config.botConfigured ? '🤖 Bot: Conectado' : '🤖 Bot: Sin Token';

    const fill = (id, arr) => {
      document.getElementById(id).innerHTML = arr.map((v) => `<option value="${escapeHtml(v)}">${escapeHtml(v)}</option>`).join('');
    };
    fill('rep-stock', config.stockOptions);
    fill('rep-activity', config.activityOptions);
    fill('rep-sanction', config.sanctionOptions);
  } catch {}

  await loadBannerState();
  if (token) await refreshAuthAndRoute(true);
  else showOnlyScreen('screen-auth');
}

async function refreshAuthAndRoute(autoEnterSingle = false) {
  try {
    const data = await api('/api/auth/me');
    showAuthError('');
    currentUser = data.user;
    destinations = data.destinations;
    const total = (destinations.canAccessAdmin ? 1 : 0) + destinations.businesses.length;
    if (total === 0) { renderPendingScreen(); return; }
    if (autoEnterSingle && total === 1) {
      if (destinations.canAccessAdmin) enterAdminPortal();
      else enterBusinessPortal(destinations.businesses[0].id);
      return;
    }
    openSelector();
  } catch (err) {
    logout(err.message || 'No se pudo validar tu sesión.');
  }
}

function renderPendingScreen() {
  activePortal = null;
  showOnlyScreen('screen-pending');
  document.getElementById('pend-name').textContent = currentUser.name;
  const dEl = document.getElementById('pend-discord');
  dEl.textContent = currentUser.discord_id;
  dEl.onclick = () => copyText(currentUser.discord_id);
  const av = document.getElementById('pend-avatar');
  if (currentUser.avatar_url) { av.src = currentUser.avatar_url; av.classList.remove('hidden'); }
  else av.classList.add('hidden');
}

document.getElementById('btn-recheck').addEventListener('click', () => refreshAuthAndRoute(true));

window.logout = (reason = '') => {
  token = null; currentUser = null; activePortal = null; activeBizId = null;
  try { localStorage.removeItem('negocios_token'); } catch {}
  showOnlyScreen('screen-auth');
  if (typeof reason === 'string' && reason) showAuthError(reason);
};

// SELECTOR
window.openSelector = async () => {
  try {
    const data = await api('/api/auth/me');
    currentUser = data.user;
    destinations = data.destinations;
  } catch {}
  activePortal = 'selector'; activeBizId = null;
  showOnlyScreen('screen-selector');
  document.getElementById('sel-username').textContent = currentUser.name;
  const av = document.getElementById('sel-avatar');
  if (currentUser.avatar_url) { av.src = currentUser.avatar_url; av.classList.remove('hidden'); }
  else av.classList.add('hidden');

  const cards = [];
  if (destinations.canAccessAdmin) {
    const subMap = { owner: 'Panel de gestión completo', principal: 'Panel de gestión completo', encargado: 'Gestión de locales asignados e informes', visual: 'Panel administrativo (Solo lectura)' };
    cards.push(`<button class="dest-card" type="button" onclick="enterAdminPortal()"><div class="dest-card-left"><div class="dest-icon">🛡️</div><div><div class="dest-name">Administración</div><div class="dest-sub">🛡️ ${escapeHtml(subMap[currentUser.role] || 'Panel de gestión')}</div></div></div><span class="dest-arrow">›</span></button>`);
  }
  for (const b of destinations.businesses) {
    cards.push(`<button class="dest-card" type="button" onclick="enterBusinessPortal(${b.id})"><div class="dest-card-left"><div class="dest-icon">🏢</div><div><div class="dest-name">${escapeHtml(b.name)}</div><div class="dest-sub">👤 ${escapeHtml(b.role)} · ${escapeHtml(b.status)}</div></div></div><span class="dest-arrow">›</span></button>`);
  }
  if (!cards.length) { renderPendingScreen(); return; }
  document.getElementById('selector-cards').innerHTML = cards.join('');
};

// ========================
// ROLES DE DISCORD (OCULTA LOS YA OCUPADOS POR OTROS NEGOCIOS)
// ========================

window.loadDiscordRoles = async (notify = false) => {
  if (!isPrincipal()) return;
  try {
    discordRolesList = await api('/api/discord/roles');
    const bizModalOpen = !document.getElementById('biz-modal').classList.contains('hidden');
    if (bizModalOpen) {
      const curBizId = Number(document.getElementById('biz-id').value) || null;
      fillDiscordRoleSelect('biz-discord-role', document.getElementById('biz-discord-role').value, curBizId);
    }
    const rsModalOpen = !document.getElementById('roles-staff-modal').classList.contains('hidden');
    if (rsModalOpen) {
      const curRsBizId = Number(document.getElementById('rs-biz-id').value) || null;
      fillDiscordRoleSelect('rs-boss-role', document.getElementById('rs-boss-role').value, curRsBizId);
    }
    if (activePortal === 'admin') {
      renderAdminDashboard();
      renderAdminBusinessesTable();
    }
    if (notify) {
      const freeCount = discordRolesList.filter((r) => !r.assigned_business_id).length;
      showToast(`🔄 ${freeCount} rol(es) libres cargados desde Discord.`);
    }
  } catch (err) {
    if (notify) showToast(err.message);
  }
};

function fillDiscordRoleSelect(selectId, currentVal = '', currentBizId = null) {
  const sel = document.getElementById(selectId);
  if (!sel) return;

  const opts = ['<option value="">— Selecciona un rol libre de Discord —</option>'];
  const availableRoles = discordRolesList.filter((r) => {
    if (currentVal && r.id === String(currentVal)) return true;
    if (!r.assigned_business_id) return true;
    if (currentBizId && Number(r.assigned_business_id) === Number(currentBizId)) return true;
    return false;
  });

  if (currentVal && !availableRoles.some((r) => r.id === String(currentVal))) {
    opts.push(`<option value="${escapeHtml(currentVal)}">Rol guardado (${escapeHtml(currentVal)})</option>`);
  }

  for (const r of availableRoles) {
    opts.push(`<option value="${escapeHtml(r.id)}">@${escapeHtml(r.name)}</option>`);
  }

  sel.innerHTML = opts.join('');
  sel.value = currentVal ? String(currentVal) : '';
}

// COMUNICADOS & LOGS
async function loadBannerState() {
  try {
    const res = await api('/api/settings/banner');
    bannerState = { type: res.type || 'info', title: res.title || '', message: res.message || '', active: Boolean(res.active) };
  } catch {}
  renderBannerEditor();
  renderLivePortalBanner();
}

function renderBannerEditor() {
  const pill = document.getElementById('comm-live-pill');
  pill.className = bannerState.active && (bannerState.title || bannerState.message) ? 'pill pill-green' : 'pill pill-gray';
  pill.textContent = bannerState.active && (bannerState.title || bannerState.message) ? 'EN VIVO' : 'INACTIVO';
  document.getElementById('comm-title').value = bannerState.title || '';
  document.getElementById('comm-message').value = bannerState.message || '';
  setBannerTypeUI(bannerState.type || 'info');
  updateBannerPreview();
}

function setBannerTypeUI(type) {
  bannerState.type = ['info', 'aviso', 'alerta', 'exito'].includes(type) ? type : 'info';
  document.querySelectorAll('#banner-type-selector .type-chip').forEach((btn) => {
    btn.className = 'type-chip';
    if (btn.dataset.btype === bannerState.type) btn.classList.add(`active-${bannerState.type}`);
  });
  updateBannerPreview();
}

function updateBannerPreview() {
  const title = (document.getElementById('comm-title').value || '').trim();
  const msg = (document.getElementById('comm-message').value || '').trim();
  document.getElementById('comm-preview').className = `portal-banner ${bannerState.type}`;
  document.getElementById('comm-prev-title').textContent = title || 'SIN TÍTULO';
  document.getElementById('comm-prev-msg').textContent = msg || 'Escribe un mensaje para previsualizar el banner.';
}

document.querySelectorAll('#banner-type-selector .type-chip').forEach((btn) => btn.addEventListener('click', () => setBannerTypeUI(btn.dataset.btype)));
document.getElementById('comm-title').addEventListener('input', updateBannerPreview);
document.getElementById('comm-message').addEventListener('input', updateBannerPreview);

function renderLivePortalBanner() {
  const el = document.getElementById('bp-live-banner');
  if (!el) return;
  if (bannerState.active && (bannerState.title || bannerState.message)) {
    el.className = `portal-banner ${bannerState.type || 'info'}`;
    document.getElementById('bp-banner-title').textContent = bannerState.title || 'COMUNICADO';
    document.getElementById('bp-banner-msg').textContent = bannerState.message || '';
    el.classList.remove('hidden');
  } else el.classList.add('hidden');
}

window.saveBannerSettings = async (forceActive) => {
  const payload = {
    type: bannerState.type,
    title: document.getElementById('comm-title').value.trim(),
    message: document.getElementById('comm-message').value.trim(),
    active: forceActive === null ? bannerState.active : Boolean(forceActive)
  };
  if (payload.active && !payload.title && !payload.message) return showToast('Escribe un título o mensaje antes de publicar.');
  try {
    const res = await api('/api/settings/banner', { method: 'PUT', body: JSON.stringify(payload) });
    bannerState = res.banner || payload;
    renderBannerEditor(); renderLivePortalBanner();
    showToast(`✅ ${res.message}`);
  } catch (err) { showToast(err.message); }
};

window.openBroadcastModal = () => {
  document.getElementById('broadcast-form').reset();
  document.getElementById('broadcast-modal').classList.remove('hidden');
};

document.getElementById('broadcast-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    const res = await api('/api/settings/broadcast', {
      method: 'POST',
      body: JSON.stringify({
        channel_id: document.getElementById('bc-channel').value.trim(),
        title: document.getElementById('bc-title').value.trim(),
        message: document.getElementById('bc-message').value.trim()
      })
    });
    closeModal('broadcast-modal');
    showToast(`📢 ${res.message}`);
  } catch (err) { showToast(err.message); }
});

async function loadLogChannels() {
  if (!isPrincipal()) return;
  try {
    const res = await api('/api/settings/log-channels');
    for (const k of LOG_CHANNEL_KEYS) {
      logChannels[k] = String(res[k] || '').replace(/\D/g, '');
      const inp = document.getElementById(`log-ch-${k}`);
      if (inp) inp.value = logChannels[k];
    }
  } catch {}
}

document.getElementById('log-channels-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const payload = {};
  for (const k of LOG_CHANNEL_KEYS) {
    const inp = document.getElementById(`log-ch-${k}`);
    payload[k] = inp ? inp.value.replace(/\D/g, '') : '';
    if (inp) inp.value = payload[k];
  }
  try {
    const res = await api('/api/settings/log-channels', { method: 'PUT', body: JSON.stringify(payload) });
    showToast(`✅ ${res.message}`);
  } catch (err) { showToast(err.message); }
});

// PORTAL ADMINISTRACIÓN
window.enterAdminPortal = () => {
  activePortal = 'admin'; activeBizId = null;
  showOnlyScreen('screen-admin');

  const roleLabels = { owner: 'PROPIETARIO', principal: 'PRINCIPAL', encargado: 'ENCARGADO', visual: 'SOLO VISUAL' };
  document.getElementById('admin-sb-name').textContent = currentUser.name;
  document.getElementById('admin-sb-role').textContent = roleLabels[currentUser.role] || currentUser.role;
  document.getElementById('admin-crumb-user').textContent = currentUser.name;
  document.getElementById('admin-hero-name').textContent = currentUser.name;
  const cnt = (destinations.businesses || []).length;
  document.getElementById('admin-sb-bizcount').textContent = `${cnt} negocio${cnt === 1 ? '' : 's'}`;

  const av = document.getElementById('admin-sb-avatar');
  if (currentUser.avatar_url) { av.src = currentUser.avatar_url; av.classList.remove('hidden'); }
  else av.classList.add('hidden');

  const prin = isPrincipal(), isEnc = currentUser.role === 'encargado', isVis = currentUser.role === 'visual';
  document.getElementById('atab-inicio').classList.toggle('hidden', isEnc);
  document.getElementById('atab-calendario').classList.toggle('hidden', isEnc);
  document.getElementById('atab-eventos').classList.toggle('hidden', !prin);
  document.getElementById('sb-admin-section-title').classList.toggle('hidden', !prin);
  document.getElementById('atab-comunicados').classList.toggle('hidden', !prin);
  document.getElementById('atab-accesos').classList.toggle('hidden', !prin);
  document.getElementById('atab-auditoria').classList.toggle('hidden', !prin);

  document.getElementById('biz-principal-btns').classList.toggle('hidden', !prin);
  document.getElementById('ops-assign-card').classList.toggle('hidden', !prin);
  document.getElementById('btn-open-report-modal').classList.toggle('hidden', isVis);

  document.getElementById('admin-hero-actions').innerHTML = prin
    ? '<button class="btn btn-white" type="button" onclick="openBusinessModal()">⊕ Añadir Negocio</button>' : '';

  switchAdminView(isEnc ? 'informes' : 'inicio');
  loadAdminAll();
};

function switchAdminView(view) {
  document.querySelectorAll('[data-aview]').forEach((b) => b.classList.toggle('active', b.dataset.aview === view));
  document.querySelectorAll('.aview').forEach((v) => v.classList.add('hidden'));
  const t = document.getElementById(`aview-${view}`);
  t.classList.remove('hidden'); t.classList.remove('anim-fade'); void t.offsetWidth; t.classList.add('anim-fade');
  if (view === 'calendario') renderCalendar();
}
document.querySelectorAll('[data-aview]').forEach((b) => b.addEventListener('click', () => switchAdminView(b.dataset.aview)));

async function loadAdminAll() {
  await Promise.allSettled([
    loadBusinesses(), loadReports(), loadBannerState(),
    isPrincipal() ? loadDiscordRoles() : Promise.resolve(),
    isPrincipal() ? loadEventsChannel() : Promise.resolve(),
    isPrincipal() ? loadAdminEvents() : Promise.resolve(),
    isPrincipal() ? loadLogChannels() : Promise.resolve(),
    isPrincipal() ? loadEncargados() : Promise.resolve(),
    isPrincipal() ? loadUsers() : Promise.resolve(),
    isPrincipal() ? loadAudit() : Promise.resolve()
  ]);
}

async function loadBusinesses() {
  try {
    businesses = await api('/api/businesses');
    renderAdminDashboard(); renderAdminBusinessesTable(); renderReportBusinessSelect(); renderOpsSection(); renderCalendar();
  } catch (err) { showToast(err.message); }
}

function renderAdminDashboard() {
  const disp = businesses.filter((b) => b.status === 'Disponible');
  const pronto = businesses.filter((b) => b.status === 'Vence pronto');
  const exp = businesses.filter((b) => b.status === 'Expirado');
  const act = businesses.filter((b) => b.status === 'Activo');

  document.getElementById('kpi-total').textContent = businesses.length;
  document.getElementById('kpi-disp').textContent = disp.length;
  document.getElementById('kpi-pronto').textContent = pronto.length;
  document.getElementById('kpi-exp').textContent = exp.length;

  document.getElementById('fc-todos').textContent = businesses.length;
  document.getElementById('fc-act').textContent = act.length;
  document.getElementById('fc-pro').textContent = pronto.length;
  document.getElementById('fc-exp').textContent = exp.length;
  document.getElementById('fc-dis').textContent = disp.length;

  document.getElementById('col-count-disp').textContent = disp.length;
  document.getElementById('col-count-pronto').textContent = pronto.length;
  document.getElementById('col-count-exp').textContent = exp.length;

  const prin = isPrincipal();
  document.getElementById('col-list-disp').innerHTML = disp.length ? disp.map((b) => `
    <div class="mini-biz-card">
      <div class="mini-biz-top"><div class="mini-biz-name">${escapeHtml(b.name)}</div><span class="xp-price">${fmtXP(b.price)}</span></div>
      <div class="mini-biz-meta"><span>Rol: ${escapeHtml(getDiscordRoleLabel(b.discord_role_id) || 'Sin asignar')}</span></div>
      <div class="mini-biz-actions">${prin ? `<button class="btn btn-sm" onclick="openBusinessModal(${b.id})">✏️ Editar / Asignar</button><button class="btn btn-red btn-sm" onclick="deleteBusiness(${b.id})">🗑️</button>` : '<span class="muted">Disponible</span>'}</div>
    </div>`).join('') : '<div class="muted text-center" style="padding:28px;">No hay negocios disponibles.</div>';

  document.getElementById('col-list-pronto').innerHTML = pronto.length ? pronto.map((b) => `
    <div class="mini-biz-card">
      <div class="mini-biz-top"><div class="mini-biz-name">${escapeHtml(b.name)}</div><span class="xp-price">${fmtXP(b.price)}</span></div>
      <div class="mini-biz-meta"><span>👤 ${escapeHtml(b.owner_name || b.owner_discord_id || 'Asignado')}</span><span>📅 ${fmtDate(b.renewal_date)} · <span class="pill pill-yellow" style="font-size:0.7rem;">${b.days_left}d</span></span></div>
      <div class="mini-biz-actions">${prin ? `<button class="btn btn-green btn-sm" onclick="renewBusiness(${b.id}, 30)">🔄 Renovar</button><button class="btn btn-sm" onclick="liberateBusiness(${b.id})">🔓 Liberar</button><button class="btn btn-purple btn-sm" onclick="enterBusinessPortal(${b.id})">🏢 Panel</button>` : '<span class="muted">Solo lectura</span>'}</div>
    </div>`).join('') : '<div class="muted text-center" style="padding:28px;">Sin vencimientos próximos.</div>';

  document.getElementById('col-list-exp').innerHTML = exp.length ? exp.map((b) => `
    <div class="mini-biz-card">
      <div class="mini-biz-top"><div class="mini-biz-name">${escapeHtml(b.name)}</div><span class="xp-price">${fmtXP(b.price)}</span></div>
      <div class="mini-biz-meta"><span>👤 ${escapeHtml(b.owner_name || b.owner_discord_id || 'Asignado')}</span><span>📅 ${fmtDate(b.renewal_date)} · <span class="pill pill-red" style="font-size:0.7rem;">Hace ${Math.abs(b.days_left || 0)}d</span></span></div>
      <div class="mini-biz-actions">${prin ? `<button class="btn btn-green btn-sm" onclick="renewBusiness(${b.id}, 30)">🔄 Renovar</button><button class="btn btn-red btn-sm" onclick="liberateBusiness(${b.id})">🔓 Liberar</button><button class="btn btn-purple btn-sm" onclick="enterBusinessPortal(${b.id})">🏢 Panel</button>` : '<span class="muted">Solo lectura</span>'}</div>
    </div>`).join('') : '<div class="muted text-center" style="padding:28px;">Sin negocios expirados.</div>';
}

function renderAdminBusinessesTable() {
  const q = (document.getElementById('biz-search').value || '').trim().toLowerCase();
  const filtered = businesses.filter((b) => {
    if (bizFilter !== 'todos' && b.status !== bizFilter) return false;
    if (q) {
      const roleLabel = getDiscordRoleLabel(b.discord_role_id);
      const blob = `${b.name} ${b.owner_name} ${b.owner_discord_id} ${b.jefe_discord_id} ${b.subboss_discord_id} ${b.discord_role_id} ${roleLabel} ${b.encargado_name} ${b.status}`.toLowerCase();
      if (!blob.includes(q)) return false;
    }
    return true;
  });

  const totalPages = Math.max(1, Math.ceil(filtered.length / bizPageSize));
  if (bizPage > totalPages) bizPage = totalPages;
  const start = (bizPage - 1) * bizPageSize;
  const pageItems = filtered.slice(start, start + bizPageSize);

  document.getElementById('biz-page-info').textContent = filtered.length ? `Mostrando ${start + 1}–${Math.min(start + bizPageSize, filtered.length)} de ${filtered.length} negocios` : 'Mostrando 0 de 0 negocios';
  document.getElementById('biz-page-num').textContent = `${bizPage} / ${totalPages}`;

  const prin = isPrincipal();
  const tbody = document.getElementById('admin-biz-tbody');
  if (!pageItems.length) { tbody.innerHTML = '<tr><td colspan="7" class="empty-cell">No hay negocios que coincidan.</td></tr>'; return; }

  tbody.innerHTML = pageItems.map((b) => {
    const subCount = (b.workers || []).filter((w) => w.role === 'Sub-jefe').length + (b.subboss_discord_id ? 1 : 0);
    const empCount = (b.workers || []).filter((w) => w.role !== 'Sub-jefe').length;

    const lines = [];
    if (b.owner_name) lines.push(`<strong>${escapeHtml(b.owner_name)}</strong>`);
    if (b.owner_discord_id) lines.push(`<div style="margin-top:3px;"><span class="muted" style="font-size:0.76rem;">👑 Dueño:</span> <span class="discord-copy" onclick="copyText('${escapeHtml(b.owner_discord_id)}')">${escapeHtml(b.owner_discord_id)}</span></div>`);
    if (b.jefe_discord_id) lines.push(`<div style="margin-top:3px;"><span class="muted" style="font-size:0.76rem;">⭐ Jefe:</span> <span class="discord-copy" onclick="copyText('${escapeHtml(b.jefe_discord_id)}')">${escapeHtml(b.jefe_discord_id)}</span></div>`);
    if (b.subboss_discord_id) lines.push(`<div style="margin-top:3px;"><span class="muted" style="font-size:0.76rem;">🛡️ Sub-jefe:</span> <span class="discord-copy" onclick="copyText('${escapeHtml(b.subboss_discord_id)}')">${escapeHtml(b.subboss_discord_id)}</span></div>`);

    const actions = prin ? `<div class="action-group">
      <button class="btn btn-purple btn-sm" title="Abrir panel" onclick="enterBusinessPortal(${b.id})">🏢 Panel</button>
      ${b.status !== 'Disponible' ? `<button class="btn btn-green btn-sm" title="Renovar +30d" onclick="renewBusiness(${b.id}, 30)">🔄</button>` : ''}
      ${b.status !== 'Disponible' ? `<button class="btn btn-yellow btn-sm" title="Liberar" onclick="liberateBusiness(${b.id})">🔓</button>` : ''}
      <button class="btn btn-blue btn-sm" title="Mandos y Equipo" onclick="openRolesStaffModal(${b.id})">👥</button>
      <button class="btn btn-sm" title="Editar" onclick="openBusinessModal(${b.id})">✏️</button>
      <button class="btn btn-red btn-sm" title="Eliminar" onclick="deleteBusiness(${b.id})">🗑️</button>
    </div>` : currentUser.role === 'encargado' ? `<button class="btn btn-white btn-sm" onclick="openWeeklyReportModal(${b.id})">📝 Informe</button>` : '<span class="muted">Solo lectura</span>';

    return `<tr>
      <td><strong style="font-size:1rem; color:#fff;">${escapeHtml(b.name)}</strong>${b.encargado_name ? `<div class="muted" style="font-size:0.8rem;">Encargado: ${escapeHtml(b.encargado_name)}</div>` : ''}</td>
      <td>${lines.length ? lines.join('') : '<span class="muted">Sin asignar</span>'}</td>
      <td style="white-space:nowrap;"><strong>${fmtDate(b.renewal_date)}</strong>${b.days_left !== null && b.status !== 'Disponible' ? `<div class="muted" style="font-size:0.8rem;">${b.days_left >= 0 ? `${b.days_left} días` : `Venció hace ${Math.abs(b.days_left)}d`}</div>` : ''}</td>
      <td>${statusPill(b.status)}</td>
      <td style="white-space:nowrap;"><div class="xp-price">${fmtXP(b.price)}</div><div style="color:#34d399; font-size:0.84rem; font-weight:600;">${fmtMoney(b.capital)}</div></td>
      <td><div style="font-size:0.82rem; line-height:1.5;"><div>${b.discord_role_id ? `<span class="discord-copy" onclick="copyText('${escapeHtml(b.discord_role_id)}')">${escapeHtml(getDiscordRoleLabel(b.discord_role_id))}</span>` : '<span class="muted">Sin rol</span>'}</div><div class="muted" style="font-size:0.8rem; margin-top:3px;">🛡️ ${subCount} sub-jefe(s) · 👤 ${empCount} emp.</div></div></td>
      <td>${actions}</td>
    </tr>`;
  }).join('');
}

document.getElementById('biz-search').addEventListener('input', () => { bizPage = 1; renderAdminBusinessesTable(); });
document.getElementById('biz-page-size').addEventListener('change', (e) => { bizPageSize = Number(e.target.value) || 12; bizPage = 1; renderAdminBusinessesTable(); });
document.getElementById('biz-prev').addEventListener('click', () => { if (bizPage > 1) { bizPage--; renderAdminBusinessesTable(); } });
document.getElementById('biz-next').addEventListener('click', () => { bizPage++; renderAdminBusinessesTable(); });
document.querySelectorAll('[data-bfilter]').forEach((btn) => btn.addEventListener('click', () => {
  bizFilter = btn.dataset.bfilter; bizPage = 1;
  document.querySelectorAll('[data-bfilter]').forEach((b) => b.classList.toggle('active', b === btn));
  renderAdminBusinessesTable();
}));

function showBotFeedback(msg, sync) {
  if (!sync || !sync.configured) return showToast(msg);
  if (sync.errors && sync.errors.length) return showToast(`${msg} · ⚠️ Bot: ${sync.errors[0]}`);
  const parts = [];
  if (sync.applied) parts.push(`+${sync.applied} rol`);
  if (sync.removed) parts.push(`-${sync.removed} rol`);
  return showToast(parts.length ? `${msg} · 🤖 ${parts.join(' · ')}` : msg);
}

window.renewBusiness = async (id, days = 30) => {
  const biz = businesses.find((b) => b.id === id);
  if (!confirm(`¿Renovar "${biz ? biz.name : (bpOverview?.business?.name || 'este negocio')}" por +${days} días?`)) return;
  try { const res = await api(`/api/businesses/${id}/renew`, { method: 'POST', body: JSON.stringify({ days }) }); showToast(`✅ ${res.message}`); }
  catch (err) { showToast(err.message); }
};

window.liberateBusiness = async (id) => {
  const biz = businesses.find((b) => b.id === id);
  if (!confirm(`¿Liberar "${biz ? biz.name : 'este negocio'}"? Se retirarán los roles al Dueño, Jefe, Sub-jefe y equipo.`)) return;
  try {
    const res = await api(`/api/businesses/${id}/liberate`, { method: 'POST' });
    showBotFeedback(res.message, res.discordSync);
    await loadDiscordRoles();
  } catch (err) { showToast(err.message); }
};

window.deleteBusiness = async (id) => {
  const biz = businesses.find((b) => b.id === id);
  if (!confirm(`¿Eliminar "${biz ? biz.name : 'este negocio'}" definitivamente?`)) return;
  try {
    const res = await api(`/api/businesses/${id}`, { method: 'DELETE' });
    closeModal('biz-modal');
    showBotFeedback(res.message, res.discordSync);
    await Promise.allSettled([loadBusinesses(), loadDiscordRoles()]);
  } catch (err) { showToast(err.message); }
};

// MODAL CREAR / EDITAR NEGOCIO
async function loadEncargados() {
  try {
    encargadosList = await api('/api/encargados');
    document.getElementById('biz-encargado').innerHTML = '<option value="">— Sin asignar —</option>' +
      encargadosList.map((u) => `<option value="${u.id}">${escapeHtml(u.name)} (${u.role})</option>`).join('');
    document.getElementById('assign-filter-enc').innerHTML = '<option value="">Todos los Encargados</option><option value="none">Sin asignar</option>' +
      encargadosList.map((u) => `<option value="${u.id}">${escapeHtml(u.name)}</option>`).join('');
    renderOpsAssignTable();
  } catch {}
}

function getModalAuthorityIds() {
  return {
    ownerId: document.getElementById('biz-owner-discord').value.replace(/\D/g, ''),
    jefeId: document.getElementById('biz-jefe-discord').value.replace(/\D/g, ''),
    subbossId: document.getElementById('biz-subboss-discord').value.replace(/\D/g, '')
  };
}

function syncQuickBizModalUI() {
  const { ownerId, jefeId, subbossId } = getModalAuthorityIds();
  const hasAny = Boolean(ownerId || jefeId || subbossId);
  document.getElementById('biz-auto-role-info').classList.toggle('hidden', !hasAny);
  const active = document.getElementById('biz-portal-active').checked;
  document.getElementById('biz-portal-warn').classList.toggle('hidden', !(active && !hasAny));
}

['biz-owner-discord', 'biz-jefe-discord', 'biz-subboss-discord'].forEach((elId) => {
  document.getElementById(elId).addEventListener('input', () => {
    const { ownerId, jefeId, subbossId } = getModalAuthorityIds();
    const hasLongId = ownerId.length >= 15 || jefeId.length >= 15 || subbossId.length >= 15;
    const sw = document.getElementById('biz-portal-active');
    if (hasLongId && !sw.checked) sw.checked = true;
    else if (!ownerId && !jefeId && !subbossId && sw.checked) sw.checked = false;
    syncQuickBizModalUI();
  });
});

document.getElementById('biz-portal-active').addEventListener('change', syncQuickBizModalUI);
document.getElementById('btn-modal-delete-biz').addEventListener('click', () => {
  const id = Number(document.getElementById('biz-id').value);
  if (id) deleteBusiness(id);
});

window.openBusinessModal = async (id = null) => {
  document.getElementById('biz-form').reset();
  document.getElementById('biz-id').value = id || '';
  const delBtn = document.getElementById('btn-modal-delete-biz');

  if (!discordRolesList.length) await loadDiscordRoles();

  if (id) {
    const b = businesses.find((x) => x.id === id);
    if (!b) return;
    document.getElementById('biz-modal-title').textContent = `✏️ Editar · ${b.name}`;
    document.getElementById('btn-submit-biz').textContent = 'Guardar Cambios';
    delBtn.classList.remove('hidden');
    document.getElementById('biz-name').value = b.name;
    document.getElementById('biz-price').value = b.price;
    document.getElementById('biz-owner-discord').value = b.owner_discord_id || '';
    document.getElementById('biz-jefe-discord').value = b.jefe_discord_id || '';
    document.getElementById('biz-subboss-discord').value = b.subboss_discord_id || '';
    fillDiscordRoleSelect('biz-discord-role', b.discord_role_id || '', b.id);
    document.getElementById('biz-renewal').value = b.renewal_date || '';
    document.getElementById('biz-capital').value = b.capital || 0;
    document.getElementById('biz-encargado').value = b.encargado_user_id || '';
    document.getElementById('biz-notes').value = b.notes || '';
    document.getElementById('biz-portal-active').checked = Boolean(b.owner_discord_id || b.jefe_discord_id || b.subboss_discord_id) && Number(b.portal_active) === 1;
  } else {
    document.getElementById('biz-modal-title').textContent = '🏪 Nuevo Negocio';
    document.getElementById('btn-submit-biz').textContent = 'Crear Negocio';
    delBtn.classList.add('hidden');
    fillDiscordRoleSelect('biz-discord-role', '', null);
    document.getElementById('biz-renewal').value = new Date(Date.now() + 30 * 86400000).toISOString().slice(0, 10);
    document.getElementById('biz-capital').value = 0;
    document.getElementById('biz-portal-active').checked = false;
  }

  syncQuickBizModalUI();
  document.getElementById('biz-modal').classList.remove('hidden');
};

document.getElementById('biz-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const id = document.getElementById('biz-id').value;
  const { ownerId, jefeId, subbossId } = getModalAuthorityIds();
  const bizRoleId = document.getElementById('biz-discord-role').value.replace(/\D/g, '');
  const portalActive = document.getElementById('biz-portal-active').checked;
  const hasAny = Boolean(ownerId || jefeId || subbossId);

  if (portalActive && !hasAny) return showToast('Ingresa al menos una ID de Discord (Dueño, Jefe o Sub-jefe) para activar el portal.');
  if (hasAny && !bizRoleId) { document.getElementById('biz-discord-role').focus(); return showToast('Selecciona el Rol del Negocio en Discord.'); }

  const existingBiz = id ? businesses.find((x) => x.id === Number(id)) : null;
  const idsChanged = !existingBiz ||
    existingBiz.owner_discord_id !== ownerId ||
    existingBiz.jefe_discord_id !== jefeId ||
    existingBiz.subboss_discord_id !== subbossId;

  const payload = {
    name: document.getElementById('biz-name').value.trim(),
    price: Number(document.getElementById('biz-price').value || 0),
    owner_name: hasAny ? (idsChanged ? '' : (existingBiz?.owner_name || '')) : '',
    owner_discord_id: ownerId,
    jefe_discord_id: jefeId,
    subboss_discord_id: subbossId,
    discord_role_id: bizRoleId,
    renewal_date: document.getElementById('biz-renewal').value,
    capital: Number(document.getElementById('biz-capital').value || 0),
    encargado_user_id: document.getElementById('biz-encargado').value || null,
    notes: document.getElementById('biz-notes').value.trim(),
    portal_active: portalActive
  };

  try {
    const res = id
      ? await api(`/api/businesses/${id}`, { method: 'PUT', body: JSON.stringify(payload) })
      : await api('/api/businesses', { method: 'POST', body: JSON.stringify(payload) });
    closeModal('biz-modal');
    showBotFeedback(res.message, res.discordSync);
    await Promise.allSettled([loadBusinesses(), loadDiscordRoles()]);
  } catch (err) { showToast(err.message); }
});

// MODAL MANDOS Y EQUIPO
window.openRolesStaffModal = async (bizId) => {
  const b = businesses.find((x) => x.id === bizId);
  if (!b) return;
  if (!discordRolesList.length) await loadDiscordRoles();

  document.getElementById('rs-biz-id').value = b.id;
  document.getElementById('rs-modal-title').textContent = `👥 Mandos y Equipo · ${b.name}`;
  document.getElementById('rs-owner-discord').value = b.owner_discord_id || '';
  document.getElementById('rs-jefe-discord').value = b.jefe_discord_id || '';
  document.getElementById('rs-subboss-discord').value = b.subboss_discord_id || '';
  fillDiscordRoleSelect('rs-boss-role', b.discord_role_id || '', b.id);
  modalWorkers = (b.workers || []).map((w) => ({ discord_id: w.discord_id, name: w.name || '', role: w.role || 'Empleado' }));
  renderModalWorkers();
  document.getElementById('roles-staff-modal').classList.remove('hidden');
};

function renderModalWorkers() {
  const box = document.getElementById('rs-workers-list');
  if (!modalWorkers.length) { box.innerHTML = '<div class="muted text-center" style="padding:12px;">Sin miembros adicionales todavía.</div>'; return; }
  box.innerHTML = modalWorkers.map((w, i) => `
    <div class="cart-row">
      <div><strong>${escapeHtml(w.name || 'Miembro')}</strong><span class="pill ${w.role === 'Sub-jefe' ? 'pill-blue' : 'pill-gray'}" style="margin-left:8px;">${escapeHtml(w.role)}</span><span class="discord-copy" style="margin-left:8px;" onclick="copyText('${escapeHtml(w.discord_id)}')">${escapeHtml(w.discord_id)}</span></div>
      <button class="btn btn-red btn-sm" type="button" onclick="removeModalWorker(${i})">✕</button>
    </div>`).join('');
}

window.removeModalWorker = (i) => { modalWorkers.splice(i, 1); renderModalWorkers(); };

document.getElementById('btn-add-worker').addEventListener('click', () => {
  const dId = document.getElementById('rs-new-worker-id').value.replace(/\D/g, '');
  const name = document.getElementById('rs-new-worker-name').value.trim();
  const role = document.getElementById('rs-new-worker-role').value;
  if (!dId) return showToast('Ingresa un ID numérico de Discord.');
  if (modalWorkers.some((w) => w.discord_id === dId)) return showToast('Ese ID ya está en el equipo.');
  modalWorkers.push({ discord_id: dId, name, role });
  document.getElementById('rs-new-worker-id').value = '';
  document.getElementById('rs-new-worker-name').value = '';
  renderModalWorkers();
});

document.getElementById('btn-save-rs').addEventListener('click', async () => {
  const id = Number(document.getElementById('rs-biz-id').value);
  const existingBiz = businesses.find((x) => x.id === id);
  const ownerId = document.getElementById('rs-owner-discord').value.replace(/\D/g, '');
  const jefeId = document.getElementById('rs-jefe-discord').value.replace(/\D/g, '');
  const subbossId = document.getElementById('rs-subboss-discord').value.replace(/\D/g, '');
  const idsChanged = !existingBiz ||
    existingBiz.owner_discord_id !== ownerId ||
    existingBiz.jefe_discord_id !== jefeId ||
    existingBiz.subboss_discord_id !== subbossId;

  try {
    const res = await api(`/api/businesses/${id}/roles-staff`, {
      method: 'PUT',
      body: JSON.stringify({
        owner_name: (ownerId || jefeId || subbossId) ? (idsChanged ? '' : (existingBiz?.owner_name || '')) : '',
        owner_discord_id: ownerId,
        jefe_discord_id: jefeId,
        subboss_discord_id: subbossId,
        discord_role_id: document.getElementById('rs-boss-role').value.trim(),
        workers: modalWorkers
      })
    });
    closeModal('roles-staff-modal');
    showBotFeedback(res.message, res.discordSync);
    await Promise.allSettled([loadBusinesses(), loadDiscordRoles()]);
  } catch (err) { showToast(err.message); }
});

document.getElementById('btn-force-sync').addEventListener('click', async () => {
  const id = document.getElementById('rs-biz-id').value;
  try { const res = await api(`/api/businesses/${id}/sync-discord`, { method: 'POST' }); showBotFeedback(res.message, res.discordSync); }
  catch (err) { showToast(err.message); }
});

// CALENDARIO
function renderCalendar() {
  const wk = ['Dom', 'Lun', 'Mar', 'Mié', 'Jue', 'Vie', 'Sáb'];
  document.getElementById('cal-weekdays').innerHTML = wk.map((d) => `<div class="cal-weekday">${d}</div>`).join('');
  const firstDay = new Date(calYear, calMonth, 1);
  const daysInMonth = new Date(calYear, calMonth + 1, 0).getDate();
  const startW = firstDay.getDay();
  document.getElementById('cal-month-label').textContent = firstDay.toLocaleDateString('es-MX', { month: 'long', year: 'numeric' });
  const todayStr = new Date().toISOString().slice(0, 10);

  let html = '';
  for (let i = 0; i < startW; i++) html += '<div class="cal-day empty"></div>';
  for (let d = 1; d <= daysInMonth; d++) {
    const iso = `${calYear}-${String(calMonth + 1).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    const items = businesses.filter((b) => b.renewal_date === iso && b.status !== 'Disponible');
    const evs = items.map((b) => {
      const cls = b.status === 'Expirado' ? 'expirado' : b.status === 'Vence pronto' ? 'pronto' : 'activo';
      return `<div class="cal-ev ${cls}" onclick="${isPrincipal() ? `openBusinessModal(${b.id})` : ''}">${escapeHtml(b.name)}</div>`;
    }).join('');
    html += `<div class="cal-day ${iso === todayStr ? 'today' : ''}"><div class="cal-day-num"><span>${d}</span></div>${evs}</div>`;
  }
  document.getElementById('cal-days').innerHTML = html;
}

document.getElementById('cal-prev').addEventListener('click', () => { calMonth--; if (calMonth < 0) { calMonth = 11; calYear--; } renderCalendar(); });
document.getElementById('cal-next').addEventListener('click', () => { calMonth++; if (calMonth > 11) { calMonth = 0; calYear++; } renderCalendar(); });
document.getElementById('cal-today').addEventListener('click', () => { const n = new Date(); calYear = n.getFullYear(); calMonth = n.getMonth(); renderCalendar(); });

// OPERACIONES / INFORMES
function getWeekBounds(dateInput) {
  const d = new Date(dateInput && dateInput.includes('T') ? dateInput : String(dateInput || '').replace(' ', 'T') + 'Z');
  const ref = isNaN(d.getTime()) ? new Date() : d;
  const day = ref.getDay();
  const diffMon = day === 0 ? -6 : 1 - day;
  const mon = new Date(ref.getFullYear(), ref.getMonth(), ref.getDate() + diffMon);
  const sun = new Date(mon.getFullYear(), mon.getMonth(), mon.getDate() + 6);
  const f = (dt) => `${String(dt.getDate()).padStart(2, '0')}/${String(dt.getMonth() + 1).padStart(2, '0')}/${dt.getFullYear()}`;
  return { key: mon.toISOString().slice(0, 10), label: `Semana: Lunes ${f(mon)} al Domingo ${f(sun)}` };
}

function renderOpsSection() { renderOpsAssignTable(); renderMyAssignedCards(); renderUnifiedReports(); }

function renderOpsAssignTable() {
  if (!isPrincipal()) return;
  const q = (document.getElementById('assign-search').value || '').trim().toLowerCase();
  const fEnc = document.getElementById('assign-filter-enc').value;
  const filtered = businesses.filter((b) => {
    if (fEnc === 'none' && b.encargado_user_id) return false;
    if (fEnc && fEnc !== 'none' && String(b.encargado_user_id || '') !== fEnc) return false;
    if (q && !`${b.name} ${b.owner_name}`.toLowerCase().includes(q)) return false;
    return true;
  });

  const totalPages = Math.max(1, Math.ceil(filtered.length / ASSIGN_PAGE_SIZE));
  if (assignPage > totalPages) assignPage = totalPages;
  const start = (assignPage - 1) * ASSIGN_PAGE_SIZE;
  const pageItems = filtered.slice(start, start + ASSIGN_PAGE_SIZE);

  document.getElementById('assign-page-info').textContent = filtered.length ? `Mostrando ${start + 1}–${Math.min(start + ASSIGN_PAGE_SIZE, filtered.length)} de ${filtered.length} locales` : 'Mostrando 0 de 0 locales';
  document.getElementById('assign-page-num').textContent = `${assignPage} / ${totalPages}`;

  const tbody = document.getElementById('ops-assign-tbody');
  if (!pageItems.length) { tbody.innerHTML = '<tr><td colspan="3" class="empty-cell">No se encontraron locales.</td></tr>'; return; }
  tbody.innerHTML = pageItems.map((b) => `
    <tr>
      <td><strong>🏪 ${escapeHtml(b.name)}</strong></td>
      <td>${b.owner_name ? escapeHtml(b.owner_name) : '<span class="muted">—</span>'}</td>
      <td style="max-width:260px;"><select onchange="quickAssignEncargado(${b.id}, this.value)"><option value="">-- Sin asignar --</option>${encargadosList.map((u) => `<option value="${u.id}" ${Number(b.encargado_user_id) === Number(u.id) ? 'selected' : ''}>${escapeHtml(u.name)}</option>`).join('')}</select></td>
    </tr>`).join('');
}

document.getElementById('assign-search').addEventListener('input', () => { assignPage = 1; renderOpsAssignTable(); });
document.getElementById('assign-filter-enc').addEventListener('change', () => { assignPage = 1; renderOpsAssignTable(); });
document.getElementById('assign-prev').addEventListener('click', () => { if (assignPage > 1) { assignPage--; renderOpsAssignTable(); } });
document.getElementById('assign-next').addEventListener('click', () => { assignPage++; renderOpsAssignTable(); });

window.quickAssignEncargado = async (bizId, encUserId) => {
  const b = businesses.find((x) => x.id === bizId);
  if (!b) return;
  try {
    await api(`/api/businesses/${bizId}`, { method: 'PUT', body: JSON.stringify({ name: b.name, encargado_user_id: encUserId ? Number(encUserId) : null }) });
    showToast(`Encargado actualizado en "${b.name}".`); await loadBusinesses();
  } catch (err) { showToast(err.message); }
};

function renderMyAssignedCards() {
  const myBiz = currentUser ? businesses.filter((b) => Number(b.encargado_user_id) === Number(currentUser.id)) : [];
  document.getElementById('my-assigned-count').textContent = myBiz.length;
  const curWeekKey = getWeekBounds(new Date().toISOString()).key;
  const reported = new Set(reportsList.filter((r) => getWeekBounds(r.created_at).key === curWeekKey).map((r) => Number(r.business_id)));
  const box = document.getElementById('my-assigned-cards');
  if (!myBiz.length) { box.innerHTML = '<div class="muted" style="grid-column:1/-1;">No tienes locales asignados a tu cargo esta semana.</div>'; return; }
  box.innerHTML = myBiz.map((b) => `
    <div class="assigned-mini-card">
      <div><strong style="font-size:0.95rem;">${escapeHtml(b.name)}</strong><div class="muted" style="font-size:0.8rem;">Dueño: ${escapeHtml(b.owner_name || 'Disponible')}</div></div>
      ${reported.has(Number(b.id)) ? '<span class="pill pill-green">REPORTADO</span>' : `<button class="btn btn-sm" type="button" onclick="openWeeklyReportModal(${b.id})">Reportar</button>`}
    </div>`).join('');
}

function renderReportBusinessSelect() {
  const list = currentUser && currentUser.role === 'encargado' ? businesses.filter((b) => Number(b.encargado_user_id) === Number(currentUser.id)) : businesses;
  document.getElementById('rep-business').innerHTML = list.length ? list.map((b) => `<option value="${b.id}">${escapeHtml(b.name)} (${escapeHtml(b.status)})</option>`).join('') : '<option value="">Sin locales disponibles</option>';
}

window.openWeeklyReportModal = (bizId = null) => {
  renderReportBusinessSelect();
  document.getElementById('rep-obs').value = '';
  if (bizId) document.getElementById('rep-business').value = String(bizId);
  document.getElementById('weekly-report-modal').classList.remove('hidden');
};

async function loadReports() {
  try { reportsList = await api('/api/reports'); renderOpsSection(); } catch {}
}

function renderUnifiedReports() {
  const q = (document.getElementById('rep-search').value || '').trim().toLowerCase();
  const filtered = reportsList.filter((r) => !q || `${r.business_name} ${r.author_name} ${r.sanction} ${r.observations}`.toLowerCase().includes(q));
  const groupsMap = new Map();
  for (const r of filtered) {
    const wk = getWeekBounds(r.created_at);
    const gKey = `${r.author_discord_id || r.author_name}__${wk.key}`;
    if (!groupsMap.has(gKey)) groupsMap.set(gKey, { author_name: r.author_name, weekLabel: wk.label, latestAt: r.created_at, items: [] });
    groupsMap.get(gKey).items.push(r);
  }

  const batches = Array.from(groupsMap.values());
  document.getElementById('ops-stat-total').textContent = businesses.length;
  document.getElementById('ops-stat-batches').textContent = batches.length;
  document.getElementById('ops-stat-reported').textContent = reportsList.length;
  document.getElementById('rep-batches-count').textContent = batches.length;

  const box = document.getElementById('reports-unified-list');
  if (!batches.length) { box.innerHTML = '<div class="empty-cell">No hay informes semanales registrados todavía.</div>'; return; }

  const prin = isPrincipal();
  box.innerHTML = batches.map((batch) => {
    const idsCsv = batch.items.map((x) => x.id).join(',');
    return `<div class="report-batch-card">
      <div class="report-batch-head">
        <div style="display:flex; align-items:center; gap:12px;">
          <div class="dest-icon" style="width:40px; height:40px; border-radius:50%; font-size:1.05rem;">👤</div>
          <div>
            <div style="display:flex; align-items:center; gap:9px; flex-wrap:wrap;"><strong style="font-size:0.98rem;">Informe por ${escapeHtml(batch.author_name)}</strong><span class="pill pill-gray" style="text-transform:none;">${escapeHtml(batch.weekLabel)}</span></div>
            <div class="muted" style="font-size:0.8rem; margin-top:2px;">Registrado el ${fmtDateTime(batch.latestAt)}</div>
          </div>
        </div>
        <div class="action-group">
          <span class="pill pill-gray">${batch.items.length} ${batch.items.length === 1 ? 'LOCAL' : 'LOCALES'}</span>
          ${prin ? `<button class="btn btn-red btn-sm" type="button" onclick="deleteReportBatch('${idsCsv}')">🗑️ Eliminar</button>` : ''}
        </div>
      </div>
      <div class="table-wrap"><table>
        <thead><tr><th>Local</th><th>Stock</th><th>Actividad</th><th>Sanción</th><th>Observaciones</th></tr></thead>
        <tbody>${batch.items.map((r) => `<tr>
          <td><strong>🏪 ${escapeHtml(r.business_name)}</strong></td>
          <td>${r.has_stock === 'Sí' ? '<span class="pill pill-green">✓ CON STOCK</span>' : '<span class="pill pill-red">✕ SIN STOCK</span>'}</td>
          <td>${r.activity === 'Sí' ? '<span class="pill pill-green">SÍ</span>' : '<span class="pill pill-red">' + escapeHtml(r.activity) + '</span>'}</td>
          <td>${r.sanction === 'Ninguna' ? '<span class="muted">Sin propuesta</span>' : `<span class="pill pill-red">${escapeHtml(r.sanction)}</span>`}</td>
          <td style="max-width:360px; white-space:pre-wrap; color:#e2e8f0;">${r.observations ? `"${escapeHtml(r.observations)}"` : '<span class="muted">—</span>'}</td>
        </tr>`).join('')}</tbody>
      </table></div>
    </div>`;
  }).join('');
}

document.getElementById('rep-search').addEventListener('input', renderUnifiedReports);
document.getElementById('report-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const business_id = document.getElementById('rep-business').value;
  if (!business_id) return showToast('Selecciona un local.');
  try {
    await api('/api/reports', {
      method: 'POST',
      body: JSON.stringify({
        business_id,
        has_stock: document.getElementById('rep-stock').value,
        activity: document.getElementById('rep-activity').value,
        sanction: document.getElementById('rep-sanction').value,
        observations: document.getElementById('rep-obs').value.trim()
      })
    });
    closeModal('weekly-report-modal'); showToast('✅ Informe semanal registrado.'); await loadReports();
  } catch (err) { showToast(err.message); }
});

window.deleteReportBatch = async (idsCsv) => {
  const ids = idsCsv.split(',').map(Number).filter(Boolean);
  if (!ids.length || !confirm(`¿Eliminar ${ids.length} informe(s) de este lote?`)) return;
  try { for (const id of ids) await api(`/api/reports/${id}`, { method: 'DELETE' }); showToast('Lote eliminado.'); await loadReports(); }
  catch (err) { showToast(err.message); }
};

// ========================
// ADMIN: EVENTOS (SOLO ENCARGADOS PRINCIPALES)
// ========================

async function loadEventsChannel() {
  if (!isPrincipal()) return;
  try {
    const res = await api('/api/settings/events-channel');
    eventsChannelId = String(res.channel_id || '').replace(/\D/g, '');
    document.getElementById('ev-channel-input').value = eventsChannelId;
  } catch {}
}

document.getElementById('btn-save-ev-channel').addEventListener('click', async () => {
  const ch = document.getElementById('ev-channel-input').value.replace(/\D/g, '');
  try {
    const res = await api('/api/settings/events-channel', { method: 'PUT', body: JSON.stringify({ channel_id: ch }) });
    eventsChannelId = res.channel_id || '';
    document.getElementById('ev-channel-input').value = eventsChannelId;
    showToast(`✅ ${res.message}`);
  } catch (err) { showToast(err.message); }
});

async function loadAdminEvents() {
  if (!isPrincipal()) return;
  try {
    adminEventsList = await api('/api/events');
    const pend = adminEventsList.filter((e) => e.status === 'Pendiente').length;
    const badge = document.getElementById('badge-events');
    badge.textContent = pend; badge.classList.toggle('hidden', pend === 0);
    renderAdminEventsList();
  } catch {}
}

function eventStatusPill(st) {
  if (st === 'Aprobado') return '<span class="pill pill-green">PUBLICADO EN DISCORD</span>';
  if (st === 'Rechazado') return '<span class="pill pill-red">RECHAZADO</span>';
  return '<span class="pill pill-yellow">PENDIENTE</span>';
}

function renderAdminEventsList() {
  const filtered = adminEventsList.filter((e) => eventFilter === 'todos' || e.status === eventFilter);
  const box = document.getElementById('admin-events-list');
  if (!filtered.length) {
    box.innerHTML = '<div class="panel-card"><div class="empty-cell">No hay solicitudes de eventos en esta categoría.</div></div>';
    return;
  }

  box.innerHTML = filtered.map((e) => {
    const imgHtml = e.image_url ? `<img src="${escapeHtml(e.image_url)}" alt="Imagen evento" class="dc-preview-img" />` : '';
    const isPending = e.status === 'Pendiente';
    return `
      <div class="admin-ev-card">
        <div class="admin-ev-head">
          <div>
            <strong style="font-size:1.05rem;">🏪 ${escapeHtml(e.business_name)}</strong>
            <span class="muted" style="margin-left:10px;">Por: ${escapeHtml(e.requester_name)} · ${fmtDateTime(e.created_at)}</span>
          </div>
          ${eventStatusPill(e.status)}
        </div>
        <div class="admin-ev-body">
          <div>
            <div class="dc-preview-label">ASÍ SE VERÁ EN DISCORD</div>
            <div class="dc-preview-box">
              <div class="dc-bot-header">
                <div class="dc-bot-avatar">📢</div>
                <div class="dc-bot-name">Origen RP · Eventos <span class="dc-bot-tag">BOT</span></div>
              </div>
              <div class="dc-msg-body">${renderDiscordMarkdown(e.title, e.description, e.business_name)}</div>
              ${imgHtml}
            </div>
          </div>
          <div style="display:flex; flex-direction:column; gap:12px;">
            <div style="background:var(--input); border:1px solid var(--border); border-radius:12px; padding:14px;">
              <div style="font-size:0.76rem; font-weight:800; letter-spacing:0.06em; color:var(--muted); text-transform:uppercase; margin-bottom:8px;">DETALLES DE REVISIÓN</div>
              <div style="font-size:0.88rem; margin-bottom:6px;"><span class="muted">Solicitante ID:</span> <span class="discord-copy" onclick="copyText('${escapeHtml(e.requester_discord_id)}')">${escapeHtml(e.requester_discord_id)}</span></div>
              <div style="font-size:0.88rem;"><span class="muted">Nota Admin:</span> ${e.admin_notes ? escapeHtml(e.admin_notes) : '<span class="muted">—</span>'}</div>
              ${e.reviewed_by ? `<div class="muted" style="font-size:0.8rem; margin-top:5px;">Revisado por: ${escapeHtml(e.reviewed_by)}</div>` : ''}
            </div>
            <div class="action-group" style="flex-direction:column;">
              ${isPending || e.status === 'Rechazado'
                ? `<button class="btn btn-green btn-full" type="button" onclick="reviewEvent(${e.id}, 'Aprobado')">✅ Autorizar y Publicar en Discord</button>`
                : `<button class="btn btn-blue btn-full" type="button" onclick="reviewEvent(${e.id}, 'Aprobado')">🔁 Re-enviar a Discord</button>`}
              ${e.status !== 'Rechazado' ? `<button class="btn btn-yellow btn-full" type="button" onclick="reviewEvent(${e.id}, 'Rechazado')">✕ Rechazar Solicitud</button>` : ''}
              <button class="btn btn-red btn-full" type="button" onclick="deleteAdminEvent(${e.id})">🗑️ Eliminar</button>
            </div>
          </div>
        </div>
      </div>`;
  }).join('');
}

document.querySelectorAll('[data-evfilter]').forEach((btn) => btn.addEventListener('click', () => {
  eventFilter = btn.dataset.evfilter;
  document.querySelectorAll('[data-evfilter]').forEach((b) => b.classList.toggle('active', b === btn));
  renderAdminEventsList();
}));

window.reviewEvent = async (id, status) => {
  if (status === 'Aprobado') {
    const ch = (document.getElementById('ev-channel-input').value || eventsChannelId || '').replace(/\D/g, '');
    if (!ch) {
      document.getElementById('ev-channel-input').focus();
      return showToast('Primero pega y guarda el ID del canal de Discord para Eventos.');
    }
    if (!confirm('¿Autorizar este evento? El bot enviará el mensaje e imagen al canal de Discord ahora mismo.')) return;
    try {
      const res = await api(`/api/events/${id}/status`, {
        method: 'PATCH',
        body: JSON.stringify({ status: 'Aprobado', channel_id: ch, admin_notes: 'Publicado en Discord' })
      });
      showToast(`📢 ${res.message}`);
    } catch (err) { showToast(err.message); }
    return;
  }

  const note = prompt('Motivo o nota para el negocio (opcional):', '') ?? '';
  try {
    const res = await api(`/api/events/${id}/status`, { method: 'PATCH', body: JSON.stringify({ status, admin_notes: note }) });
    showToast(res.message);
  } catch (err) { showToast(err.message); }
};

window.deleteAdminEvent = async (id) => {
  if (!confirm('¿Eliminar esta solicitud de evento?')) return;
  try { await api(`/api/events/${id}`, { method: 'DELETE' }); showToast('Evento eliminado.'); }
  catch (err) { showToast(err.message); }
};

// ACCESOS
async function loadUsers() {
  if (!isPrincipal()) return;
  try {
    usersList = await api('/api/users');
    const pend = usersList.filter((u) => u.role === 'pendiente').length;
    const badge = document.getElementById('badge-users');
    badge.textContent = pend; badge.classList.toggle('hidden', pend === 0);

    const labels = {
      owner: '<span class="pill pill-purple">Propietario</span>',
      principal: '<span class="pill pill-blue">Encargado Principal</span>',
      encargado: '<span class="pill pill-green">Encargado Negocios</span>',
      visual: '<span class="pill pill-gray">Solo Visual</span>',
      pendiente: '<span class="pill pill-yellow">Pendiente</span>',
      rechazado: '<span class="pill pill-red">Bloqueado</span>'
    };
    const isOwner = currentUser.role === 'owner';

    document.getElementById('users-tbody').innerHTML = usersList.map((u) => {
      let actions = '';
      if (u.role === 'owner') actions = '<span class="muted">Dueño del sistema</span>';
      else if (u.id === currentUser.id) actions = '<span class="muted">Tu cuenta</span>';
      else if (!isOwner && u.role === 'principal') actions = '<span class="muted">Protegido</span>';
      else actions = `<div class="action-group">${isOwner ? `<button class="btn btn-blue btn-sm" onclick="setUserRole(${u.id}, 'principal')">Principal</button>` : ''}<button class="btn btn-green btn-sm" onclick="setUserRole(${u.id}, 'encargado')">Encargado</button><button class="btn btn-sm" onclick="setUserRole(${u.id}, 'visual')">Visual</button><button class="btn btn-yellow btn-sm" onclick="setUserRole(${u.id}, 'rechazado')">Bloquear</button><button class="btn btn-red btn-sm" onclick="deleteUser(${u.id})">🗑️</button></div>`;
      return `<tr>
        <td><div style="display:flex; align-items:center; gap:10px;">${u.avatar_url ? `<img src="${escapeHtml(u.avatar_url)}" style="width:30px; height:30px; border-radius:50%;" />` : ''}<strong>${escapeHtml(u.name)}</strong></div></td>
        <td><span class="discord-copy" onclick="copyText('${escapeHtml(u.discord_id)}')">${escapeHtml(u.discord_id)}</span></td>
        <td>${labels[u.role] || escapeHtml(u.role)}</td>
        <td>${actions}</td>
      </tr>`;
    }).join('');
  } catch {}
}

window.setUserRole = async (id, role) => {
  try { await api(`/api/users/${id}/role`, { method: 'PATCH', body: JSON.stringify({ role }) }); showToast('Permiso actualizado.'); }
  catch (err) { showToast(err.message); }
};

window.deleteUser = async (id) => {
  if (!confirm('¿Eliminar esta cuenta definitivamente?')) return;
  try { await api(`/api/users/${id}`, { method: 'DELETE' }); showToast('Cuenta eliminada.'); }
  catch (err) { showToast(err.message); }
};

// AUDITORÍA
async function loadAudit() {
  if (!isPrincipal()) return;
  try { auditList = await api('/api/audit'); renderAuditTable(); } catch {}
}

function buildDiff(log) {
  if (!log.before && !log.after) return '';
  const fields = ['name', 'price', 'capital', 'owner_name', 'owner_discord_id', 'jefe_discord_id', 'subboss_discord_id', 'renewal_date', 'status', 'discord_role_id', 'role'];
  const lines = [];
  if (log.before && log.after) {
    for (const f of fields) if (String(log.before[f] ?? '') !== String(log.after[f] ?? '')) lines.push(`${f}: "${log.before[f] ?? '—'}" → "${log.after[f] ?? '—'}"`);
  } else if (log.after) lines.push(`Nuevo: ${log.after.name || log.after.business_name || log.after.title || ''}`);
  else if (log.before) lines.push(`Previo: ${log.before.name || log.before.business_name || ''}`);
  return lines.length ? `<div class="diff-box">${lines.map((l) => escapeHtml(l)).join('<br/>')}</div>` : '';
}

function renderAuditTable() {
  const q = (document.getElementById('audit-search').value || '').trim().toLowerCase();
  const filtered = auditList.filter((a) => !q || `${a.actor_name} ${a.action} ${a.summary}`.toLowerCase().includes(q));
  const tbody = document.getElementById('audit-tbody');
  if (!filtered.length) { tbody.innerHTML = '<tr><td colspan="4" class="empty-cell">Sin registros de auditoría.</td></tr>'; return; }
  tbody.innerHTML = filtered.map((log) => {
    const canRev = !log.reverted && !['REVERT', 'DELETE_USER', 'DELETE_EVENT', 'CREATE_EVENT_REQUEST', 'BROADCAST_GLOBAL', 'UPDATE_LOG_CHANNELS'].includes(log.action) && (log.before || log.after);
    return `<tr>
      <td style="white-space:nowrap;">${fmtDateTime(log.created_at)}</td>
      <td><strong>${escapeHtml(log.actor_name)}</strong><br/><span class="discord-copy" style="margin-top:4px;" onclick="copyText('${escapeHtml(log.actor_discord_id)}')">${escapeHtml(log.actor_discord_id)}</span></td>
      <td><span class="pill pill-gray" style="margin-bottom:5px;">#${log.id} · ${escapeHtml(log.action)}</span><div>${escapeHtml(log.summary)}</div>${buildDiff(log)}</td>
      <td>${log.reverted ? `<span class="pill pill-blue">Revertido (${escapeHtml(log.reverted_by)})</span>` : canRev ? `<button class="btn btn-yellow btn-sm" onclick="revertAudit(${log.id})">↩ Revertir</button>` : '<span class="muted">—</span>'}</td>
    </tr>`;
  }).join('');
}

document.getElementById('audit-search').addEventListener('input', renderAuditTable);
window.revertAudit = async (id) => {
  if (!confirm(`¿Revertir el movimiento #${id} al estado anterior?`)) return;
  try { const res = await api(`/api/audit/${id}/revert`, { method: 'POST' }); showToast(`↩ ${res.message}`); }
  catch (err) { showToast(err.message); }
};

// ========================
// PORTAL B: MI NEGOCIO
// ========================

window.enterBusinessPortal = async (businessId) => {
  activePortal = 'business'; activeBizId = Number(businessId); cart = [];
  showOnlyScreen('screen-biz');
  document.getElementById('bp-sb-username').textContent = currentUser.name;
  const av = document.getElementById('bp-sb-avatar');
  if (currentUser.avatar_url) { av.src = currentUser.avatar_url; av.classList.remove('hidden'); }
  else av.classList.add('hidden');

  renderLivePortalBanner();
  switchBizView('inicio');
  await loadBusinessPanelAll();
};

function switchBizView(view) {
  document.querySelectorAll('[data-bview]').forEach((b) => b.classList.toggle('active-white', b.dataset.bview === view));
  document.querySelectorAll('.bview').forEach((v) => v.classList.add('hidden'));
  const t = document.getElementById(`bview-${view}`);
  t.classList.remove('hidden'); t.classList.remove('anim-fade'); void t.offsetWidth; t.classList.add('anim-fade');
}
document.querySelectorAll('[data-bview]').forEach((b) => b.addEventListener('click', () => switchBizView(b.dataset.bview)));

async function loadBusinessPanelAll() {
  if (!activeBizId) return;
  try {
    const ov = await api(`/api/panel/${activeBizId}/overview`);
    bpOverview = ov;
    renderBusinessOverview();

    const results = await Promise.allSettled([
      api(`/api/panel/${activeBizId}/items`),
      api(`/api/panel/${activeBizId}/sales`),
      api(`/api/panel/${activeBizId}/events`),
      api(`/api/panel/${activeBizId}/team`),
      loadBannerState()
    ]);

    bpItems = results[0].status === 'fulfilled' ? results[0].value : [];
    bpSales = results[1].status === 'fulfilled' ? results[1].value : [];
    bpEvents = results[2].status === 'fulfilled' ? results[2].value : [];
    bpTeam = results[3].status === 'fulfilled' ? results[3].value : { owner: {}, jefe: {}, subboss: {}, discord_role_id: '', members: [] };

    renderCalculatorItems(); renderCart(); renderBusinessSales(); renderBusinessEvents(); renderBusinessSettingsItems(); renderBusinessTeam();
    updateEventComposerPreview();
  } catch (err) { showToast(err.message); openSelector(); }
}

function renderBusinessOverview() {
  if (!bpOverview) return;
  const b = bpOverview.business;
  const canManage = bpOverview.access.canManage;
  const canEditCapitalOrRenew = Boolean(bpOverview.access.isPrincipalAdmin && isPrincipal());

  document.getElementById('bp-sb-bizname').textContent = b.name;
  document.getElementById('bp-sb-role').textContent = bpOverview.access.panelRole;
  applyStatusBadge(document.getElementById('bp-sb-status'), b.status);
  applyStatusBadge(document.getElementById('bp-ov-status'), b.status);

  document.getElementById('bp-ov-name').textContent = b.name;
  document.getElementById('bp-ov-owner').textContent = b.owner_name || b.owner_discord_id || 'Sin dueño asignado';
  document.getElementById('bp-ov-renewal').textContent = `📅 ${fmtDate(b.renewal_date)}`;
  document.getElementById('bp-ov-days').textContent = b.days_left === null ? '—' : b.days_left >= 0 ? `${b.days_left} días` : `Vencido (${Math.abs(b.days_left)}d)`;
  document.getElementById('bp-ov-capital').textContent = fmtMoney(b.capital);
  document.getElementById('bp-ov-xp').textContent = fmtXP(b.price);

  // Renovación, Ajuste de Capital e Ítems de Calculadora: exclusivos de Encargado Principal / Propietario
  document.getElementById('bp-renew-card').classList.toggle('hidden', !canEditCapitalOrRenew);
  document.getElementById('bp-capital-card').classList.toggle('hidden', !canEditCapitalOrRenew);
  if (canEditCapitalOrRenew) {
    document.getElementById('bp-renew-sub').textContent = `Cuota mensual del negocio: ${fmtXP(b.price)}.`;
    document.getElementById('bp-renew-action').innerHTML = b.status !== 'Disponible'
      ? `<button class="btn btn-green" type="button" onclick="renewBusiness(${b.id}, 30)">🔄 Renovar +30 días</button>` : '<span class="pill pill-gray">Disponible</span>';
  }

  document.getElementById('bp-item-form-card').classList.toggle('hidden', !canEditCapitalOrRenew);
  document.getElementById('th-item-actions').classList.toggle('hidden', !canEditCapitalOrRenew);
  document.getElementById('th-sale-del').classList.toggle('hidden', !canManage);
  document.getElementById('bp-team-form-card').classList.toggle('hidden', !canManage);
  document.getElementById('th-team-actions').classList.toggle('hidden', !canManage);

  document.getElementById('bp-stat-orders').textContent = bpOverview.stats.orders_count.toLocaleString('es-ES');
  document.getElementById('bp-stat-sales').textContent = fmtMoney(bpOverview.stats.total_sales);
  document.getElementById('bp-stat-profit').textContent = fmtMoney(bpOverview.stats.total_profit);

  const wb = document.getElementById('bp-weekly-board');
  const board = bpOverview.weeklyLeaderboard || [];
  if (!board.length) wb.innerHTML = '<div class="muted">🏆 Aún no hay ventas esta semana. El empleado de la semana se calcula automáticamente.</div>';
  else {
    const medals = ['🥇', '🥈', '🥉', '4️⃣', '5️⃣'];
    wb.innerHTML = `<div style="display:flex; flex-direction:column; gap:10px;">${board.map((r, i) => `
      <div class="cart-row">
        <div style="display:flex; align-items:center; gap:12px;"><span style="font-size:1.3rem;">${medals[i] || '⭐'}</span><div><strong>${escapeHtml(r.seller_name)}</strong><div class="muted" style="font-size:0.82rem;">${r.orders_count} orden(es) esta semana</div></div></div>
        <div style="text-align:right;"><strong style="color:#34d399; font-size:1rem;">${fmtMoney(r.total_sales)}</strong><div style="font-size:0.8rem; color:var(--purple);">Beneficio: ${fmtMoney(r.total_profit)}</div></div>
      </div>`).join('')}</div>`;
  }
}

window.adjustBusinessCapital = async (type) => {
  const inp = document.getElementById('bp-capital-input');
  const amount = Number(inp.value || 0);
  if (!amount || amount <= 0) return showToast('Ingresa un importe mayor a 0.');
  try {
    const res = await api(`/api/panel/${activeBizId}/capital`, { method: 'POST', body: JSON.stringify({ type, amount }) });
    inp.value = ''; showToast(`✅ ${res.message}`);
  } catch (err) { showToast(err.message); }
};

function renderCalculatorItems() {
  const cats = [...new Set(bpItems.map((i) => i.category || 'General'))];
  const sel = document.getElementById('calc-cat-filter');
  const cur = sel.value;
  sel.innerHTML = '<option value="">Todas</option>' + cats.map((c) => `<option value="${escapeHtml(c)}">${escapeHtml(c)}</option>`).join('');
  if (cats.includes(cur)) sel.value = cur;

  const q = (document.getElementById('calc-search').value || '').trim().toLowerCase();
  const cat = sel.value;
  const filtered = bpItems.filter((i) => (!cat || i.category === cat) && (!q || `${i.name} ${i.category}`.toLowerCase().includes(q)));

  const grid = document.getElementById('calc-items-grid');
  if (!bpItems.length) { grid.innerHTML = '<div class="muted" style="grid-column:1/-1; text-align:center; padding:30px;">Aún no hay ítems configurados para este negocio.</div>'; return; }
  if (!filtered.length) { grid.innerHTML = '<div class="muted" style="grid-column:1/-1; text-align:center; padding:26px;">Sin coincidencias.</div>'; return; }
  grid.innerHTML = filtered.map((it) => `
    <button class="calc-item-btn" type="button" onclick="addToCart(${it.id})">
      <span class="calc-item-cat">${escapeHtml(it.category)}</span>
      <span class="calc-item-name">${escapeHtml(it.name)}</span>
      <span class="calc-item-price">${fmtMoney(it.sell_price)}</span>
      <span class="calc-item-profit">Ganancia: ${fmtMoney(it.profit)}</span>
    </button>`).join('');
}

document.getElementById('calc-search').addEventListener('input', renderCalculatorItems);
document.getElementById('calc-cat-filter').addEventListener('change', renderCalculatorItems);

window.addToCart = (itemId) => {
  const it = bpItems.find((i) => i.id === itemId);
  if (!it) return;
  const ex = cart.find((c) => c.item_id === itemId);
  if (ex) ex.qty += 1;
  else cart.push({ item_id: it.id, name: it.name, cost_price: it.cost_price, sell_price: it.sell_price, qty: 1 });
  renderCart();
};

window.changeCartQty = (idx, d) => {
  if (!cart[idx]) return;
  cart[idx].qty += d;
  if (cart[idx].qty <= 0) cart.splice(idx, 1);
  renderCart();
};

window.clearCart = () => {
  cart = []; document.getElementById('calc-client').value = ''; document.getElementById('calc-notes').value = ''; renderCart();
};

function renderCart() {
  const box = document.getElementById('calc-cart-list');
  box.innerHTML = !cart.length ? '<div class="muted text-center" style="padding:20px;">Selecciona ítems para armar una orden.</div>' : cart.map((c, idx) => `
    <div class="cart-row">
      <div><strong style="font-size:0.94rem;">${escapeHtml(c.name)}</strong><div class="muted" style="font-size:0.8rem;">${fmtMoney(c.sell_price)} c/u · Sub: ${fmtMoney(c.sell_price * c.qty)}</div></div>
      <div class="qty-box"><button class="qty-btn" type="button" onclick="changeCartQty(${idx}, -1)">−</button><strong style="min-width:24px; text-align:center;">${c.qty}</strong><button class="qty-btn" type="button" onclick="changeCartQty(${idx}, 1)">＋</button></div>
    </div>`).join('');
  const cost = cart.reduce((a, c) => a + c.cost_price * c.qty, 0);
  const total = cart.reduce((a, c) => a + c.sell_price * c.qty, 0);
  document.getElementById('cart-cost').textContent = fmtMoney(cost);
  document.getElementById('cart-total').textContent = fmtMoney(total);
  document.getElementById('cart-profit').textContent = fmtMoney(total - cost);
}

document.getElementById('btn-submit-sale').addEventListener('click', async () => {
  if (!cart.length) return showToast('Agrega al menos un ítem a la orden.');
  try {
    const res = await api(`/api/panel/${activeBizId}/sales`, {
      method: 'POST',
      body: JSON.stringify({
        items: cart.map((c) => ({ item_id: c.item_id, qty: c.qty })),
        client_name: document.getElementById('calc-client').value.trim(),
        notes: document.getElementById('calc-notes').value.trim()
      })
    });
    clearCart(); showToast(`✅ ${res.message}`);
  } catch (err) { showToast(err.message); }
});

function renderBusinessSales() {
  const q = (document.getElementById('sales-search').value || '').trim().toLowerCase();
  const canManage = bpOverview?.access?.canManage;
  const filtered = bpSales.filter((s) => !q || `${s.seller_name} ${s.client_name} ${s.notes} ${s.items.map((i) => i.name).join(' ')}`.toLowerCase().includes(q));
  const tbody = document.getElementById('bp-sales-tbody');
  if (!filtered.length) { tbody.innerHTML = `<tr><td colspan="${canManage ? 7 : 6}" class="empty-cell">Aún no hay ventas registradas.</td></tr>`; return; }
  tbody.innerHTML = filtered.map((s) => `<tr>
    <td style="white-space:nowrap;">${fmtDateTime(s.created_at)}</td>
    <td><strong>${escapeHtml(s.seller_name)}</strong></td>
    <td>${escapeHtml(s.client_name || '—')}</td>
    <td><div>${s.items.map((i) => `${i.qty}x ${escapeHtml(i.name)}`).join(', ')}</div>${s.notes ? `<div class="muted" style="font-size:0.8rem; margin-top:2px;">Nota: ${escapeHtml(s.notes)}</div>` : ''}</td>
    <td><strong style="color:#34d399;">${fmtMoney(s.total_sale)}</strong></td>
    <td><strong style="color:var(--purple);">${fmtMoney(s.total_profit)}</strong></td>
    ${canManage ? `<td><button class="btn btn-red btn-sm" onclick="deleteSale(${s.id})">🗑️</button></td>` : ''}
  </tr>`).join('');
}

document.getElementById('sales-search').addEventListener('input', renderBusinessSales);
window.deleteSale = async (saleId) => {
  if (!confirm('¿Eliminar esta venta del historial?')) return;
  try { await api(`/api/panel/${activeBizId}/sales/${saleId}`, { method: 'DELETE' }); showToast('Venta eliminada.'); }
  catch (err) { showToast(err.message); }
};

// SOLICITAR EVENTO
function updateEventComposerPreview() {
  const title = (document.getElementById('ev-title').value || '').trim();
  const desc = (document.getElementById('ev-desc').value || '').trim();
  const urlVal = (document.getElementById('ev-image-url').value || '').trim();
  const finalImg = evUploadedDataUrl || (/^https?:\/\//i.test(urlVal) ? urlVal : '');
  const bizName = bpOverview?.business?.name || '';

  document.getElementById('ev-live-preview').innerHTML = renderDiscordMarkdown(title, desc, title || desc ? bizName : '');

  const imgWrap = document.getElementById('ev-live-img-wrap');
  if (finalImg) {
    imgWrap.innerHTML = `<img src="${escapeHtml(finalImg)}" alt="Vista previa" class="dc-preview-img" onerror="this.style.display='none';" />`;
    imgWrap.classList.remove('hidden');
  } else {
    imgWrap.innerHTML = '';
    imgWrap.classList.add('hidden');
  }
}

function handleEventImageFile(file) {
  if (!file) return;
  const validTypes = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];
  if (!validTypes.includes(file.type)) return showToast('Formato no permitido. Usa PNG, JPG, GIF o WebP.');
  if (file.size > 4 * 1024 * 1024) return showToast('La imagen supera el máximo de 4MB.');

  const reader = new FileReader();
  reader.onload = () => {
    evUploadedDataUrl = String(reader.result || '');
    document.getElementById('ev-image-url').value = '';
    document.getElementById('ev-file-name').textContent = `🖼️ ${file.name} (${(file.size / 1024).toFixed(0)} KB)`;
    document.getElementById('ev-file-badge').classList.remove('hidden');
    updateEventComposerPreview();
  };
  reader.readAsDataURL(file);
}

const evDropzone = document.getElementById('ev-dropzone');
const evFileInput = document.getElementById('ev-file');

evDropzone.addEventListener('click', () => evFileInput.click());
evFileInput.addEventListener('change', (e) => handleEventImageFile(e.target.files?.[0]));
evDropzone.addEventListener('dragover', (e) => { e.preventDefault(); evDropzone.classList.add('dragover'); });
evDropzone.addEventListener('dragleave', () => evDropzone.classList.remove('dragover'));
evDropzone.addEventListener('drop', (e) => {
  e.preventDefault();
  evDropzone.classList.remove('dragover');
  handleEventImageFile(e.dataTransfer?.files?.[0]);
});

document.getElementById('ev-clear-img').addEventListener('click', () => {
  evUploadedDataUrl = '';
  evFileInput.value = '';
  document.getElementById('ev-file-badge').classList.add('hidden');
  updateEventComposerPreview();
});

document.getElementById('ev-title').addEventListener('input', updateEventComposerPreview);
document.getElementById('ev-desc').addEventListener('input', updateEventComposerPreview);
document.getElementById('ev-image-url').addEventListener('input', () => {
  if (evUploadedDataUrl) {
    evUploadedDataUrl = '';
    evFileInput.value = '';
    document.getElementById('ev-file-badge').classList.add('hidden');
  }
  updateEventComposerPreview();
});

function renderBusinessEvents() {
  const tbody = document.getElementById('bp-events-tbody');
  if (!bpEvents.length) { tbody.innerHTML = '<tr><td colspan="5" class="empty-cell">Aún no has enviado solicitudes de eventos.</td></tr>'; return; }
  tbody.innerHTML = bpEvents.map((e) => `<tr>
    <td style="white-space:nowrap;">${fmtDateTime(e.created_at)}</td>
    <td style="max-width:340px;"><strong>${escapeHtml(e.title)}</strong>${e.description ? `<div class="muted" style="font-size:0.84rem; margin-top:3px; white-space:pre-wrap;">${escapeHtml(e.description.slice(0, 140))}${e.description.length > 140 ? '…' : ''}</div>` : ''}${e.image_url ? '<div style="margin-top:4px;"><span class="pill pill-gray">🖼️ Con imagen</span></div>' : ''}</td>
    <td>${escapeHtml(e.requester_name)}</td>
    <td>${eventStatusPill(e.status)}</td>
    <td>${escapeHtml(e.admin_notes || 'En revisión')}</td>
  </tr>`).join('');
}

document.getElementById('bp-event-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const title = document.getElementById('ev-title').value.trim();
  const description = document.getElementById('ev-desc').value.trim();
  const image_url = evUploadedDataUrl || document.getElementById('ev-image-url').value.trim();
  if (!title && !description) return showToast('Escribe el título o mensaje de tu evento.');

  try {
    const res = await api(`/api/panel/${activeBizId}/events`, {
      method: 'POST',
      body: JSON.stringify({ title, description, image_url })
    });
    document.getElementById('bp-event-form').reset();
    evUploadedDataUrl = '';
    evFileInput.value = '';
    document.getElementById('ev-file-badge').classList.add('hidden');
    updateEventComposerPreview();
    showToast(`📨 ${res.message}`);
  } catch (err) { showToast(err.message); }
});

// AJUSTES CALCULADORA (SOLO ENCARGADO PRINCIPAL / PROPIETARIO PUEDE EDITAR)
function renderBusinessSettingsItems() {
  const canEditItems = Boolean(bpOverview?.access?.isPrincipalAdmin && isPrincipal());
  document.getElementById('bp-items-count').textContent = bpItems.length;
  const tbody = document.getElementById('bp-items-tbody');
  if (!bpItems.length) { tbody.innerHTML = `<tr><td colspan="${canEditItems ? 6 : 5}" class="empty-cell">Sin ítems configurados.</td></tr>`; return; }
  tbody.innerHTML = bpItems.map((it) => `<tr>
    <td><strong>${escapeHtml(it.name)}</strong></td>
    <td><span class="pill pill-gray">${escapeHtml(it.category)}</span></td>
    <td>${fmtMoney(it.cost_price)}</td>
    <td><strong style="color:#34d399;">${fmtMoney(it.sell_price)}</strong></td>
    <td><strong style="color:var(--purple);">${fmtMoney(it.profit)}</strong></td>
    ${canEditItems ? `<td><div class="action-group"><button class="btn btn-sm" onclick="editItem(${it.id})">✏️</button><button class="btn btn-red btn-sm" onclick="deleteItem(${it.id})">🗑️</button></div></td>` : ''}
  </tr>`).join('');
}

window.editItem = (id) => {
  const it = bpItems.find((i) => i.id === id);
  if (!it) return;
  document.getElementById('item-edit-id').value = it.id;
  document.getElementById('item-name').value = it.name;
  document.getElementById('item-cat').value = it.category;
  document.getElementById('item-cost').value = it.cost_price;
  document.getElementById('item-sell').value = it.sell_price;
  document.getElementById('bp-item-form-title').textContent = `✏️ Editando: ${it.name}`;
  document.getElementById('btn-save-item').textContent = '💾 Actualizar Ítem';
  document.getElementById('btn-cancel-item-edit').classList.remove('hidden');
};

window.resetItemForm = () => {
  document.getElementById('bp-item-form').reset();
  document.getElementById('item-edit-id').value = '';
  document.getElementById('bp-item-form-title').textContent = '➕ Añadir Ítem a la Calculadora';
  document.getElementById('btn-save-item').textContent = '💾 Guardar Ítem';
  document.getElementById('btn-cancel-item-edit').classList.add('hidden');
};

document.getElementById('bp-item-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const editId = document.getElementById('item-edit-id').value;
  const payload = {
    name: document.getElementById('item-name').value.trim(),
    category: document.getElementById('item-cat').value.trim() || 'General',
    cost_price: Number(document.getElementById('item-cost').value || 0),
    sell_price: Number(document.getElementById('item-sell').value || 0)
  };
  try {
    if (editId) { await api(`/api/panel/${activeBizId}/items/${editId}`, { method: 'PUT', body: JSON.stringify(payload) }); showToast('Ítem actualizado.'); }
    else { await api(`/api/panel/${activeBizId}/items`, { method: 'POST', body: JSON.stringify(payload) }); showToast('Ítem agregado.'); }
    resetItemForm();
  } catch (err) { showToast(err.message); }
});

window.deleteItem = async (id) => {
  if (!confirm('¿Eliminar este ítem?')) return;
  try { await api(`/api/panel/${activeBizId}/items/${id}`, { method: 'DELETE' }); showToast('Ítem eliminado.'); }
  catch (err) { showToast(err.message); }
};

// EQUIPO DEL NEGOCIO
function renderBusinessTeam() {
  const canManage = bpOverview?.access?.canManage;
  document.getElementById('bp-team-role-pill').textContent = bpTeam.discord_role_id ? `Rol Discord: ${bpTeam.discord_role_id}` : 'Sin rol Discord vinculado';

  const rows = [];
  if (bpTeam.owner && (bpTeam.owner.name || bpTeam.owner.discord_id)) {
    rows.push(`<tr><td><strong>${escapeHtml(bpTeam.owner.name || 'Dueño')}</strong></td><td><span class="discord-copy" onclick="copyText('${escapeHtml(bpTeam.owner.discord_id)}')">${escapeHtml(bpTeam.owner.discord_id || '—')}</span></td><td><span class="pill pill-purple">👑 DUEÑO</span></td>${canManage ? '<td><span class="muted">Titular</span></td>' : ''}</tr>`);
  }
  if (bpTeam.jefe && bpTeam.jefe.discord_id) {
    rows.push(`<tr><td><strong>Jefe del Negocio</strong></td><td><span class="discord-copy" onclick="copyText('${escapeHtml(bpTeam.jefe.discord_id)}')">${escapeHtml(bpTeam.jefe.discord_id)}</span></td><td><span class="pill pill-green">⭐ JEFE</span></td>${canManage ? '<td><span class="muted">Autoridad</span></td>' : ''}</tr>`);
  }
  if (bpTeam.subboss && bpTeam.subboss.discord_id) {
    rows.push(`<tr><td><strong>Sub-jefe Titular</strong></td><td><span class="discord-copy" onclick="copyText('${escapeHtml(bpTeam.subboss.discord_id)}')">${escapeHtml(bpTeam.subboss.discord_id)}</span></td><td><span class="pill pill-blue">🛡️ SUB-JEFE</span></td>${canManage ? '<td><span class="muted">Autoridad</span></td>' : ''}</tr>`);
  }
  for (const m of bpTeam.members || []) {
    const isSub = m.role === 'Sub-jefe';
    const toggleBtn = isSub
      ? `<button class="btn btn-yellow btn-sm" onclick="changeTeamMemberRole('${escapeHtml(m.discord_id)}', 'Empleado')">↓ Degradar</button>`
      : `<button class="btn btn-blue btn-sm" onclick="changeTeamMemberRole('${escapeHtml(m.discord_id)}', 'Sub-jefe')">↑ Ascender a Sub-jefe</button>`;
    rows.push(`<tr>
      <td><strong>${escapeHtml(m.name || 'Miembro')}</strong></td>
      <td><span class="discord-copy" onclick="copyText('${escapeHtml(m.discord_id)}')">${escapeHtml(m.discord_id)}</span></td>
      <td>${isSub ? '<span class="pill pill-blue">🛡️ SUB-JEFE</span>' : '<span class="pill pill-gray">👤 EMPLEADO</span>'}</td>
      ${canManage ? `<td><div class="action-group">${toggleBtn}<button class="btn btn-red btn-sm" onclick="removeTeamMember('${escapeHtml(m.discord_id)}')">✕ Quitar</button></div></td>` : ''}
    </tr>`);
  }

  document.getElementById('bp-team-tbody').innerHTML = rows.length ? rows.join('') : `<tr><td colspan="${canManage ? 4 : 3}" class="empty-cell">Sin miembros registrados.</td></tr>`;
}

document.getElementById('bp-team-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    const res = await api(`/api/panel/${activeBizId}/team`, {
      method: 'POST',
      body: JSON.stringify({
        discord_id: document.getElementById('tm-discord').value.trim(),
        name: document.getElementById('tm-name').value.trim(),
        role: document.getElementById('tm-role').value
      })
    });
    document.getElementById('bp-team-form').reset(); showBotFeedback(res.message, res.discordSync);
  } catch (err) { showToast(err.message); }
});

window.changeTeamMemberRole = async (discordId, nextRole) => {
  try {
    const res = await api(`/api/panel/${activeBizId}/team/${discordId}/role`, { method: 'PATCH', body: JSON.stringify({ role: nextRole }) });
    showBotFeedback(res.message, res.discordSync);
  } catch (err) { showToast(err.message); }
};

window.removeTeamMember = async (discordId) => {
  if (!confirm(`¿Retirar a ${discordId} del equipo? El bot le quitará los roles del negocio en Discord.`)) return;
  try { const res = await api(`/api/panel/${activeBizId}/team/${discordId}`, { method: 'DELETE' }); showBotFeedback(res.message, res.discordSync); }
  catch (err) { showToast(err.message); }
};

// TIEMPO REAL
socket.on('businesses:updated', () => {
  if (activePortal === 'admin') {
    loadBusinesses();
    if (isPrincipal()) loadDiscordRoles();
  }
});
socket.on('panel:updated', ({ businessId }) => { if (activePortal === 'business' && Number(businessId) === Number(activeBizId)) loadBusinessPanelAll(); });
socket.on('banner:updated', () => loadBannerState());
socket.on('events:updated', () => {
  if (activePortal === 'admin' && isPrincipal()) loadAdminEvents();
  if (activePortal === 'business' && activeBizId) loadBusinessPanelAll();
});
socket.on('reports:updated', () => { if (activePortal === 'admin') loadReports(); });
socket.on('users:updated', () => { if (activePortal === 'admin' && isPrincipal()) { loadUsers(); loadEncargados(); } });
socket.on('audit:updated', () => { if (activePortal === 'admin' && isPrincipal()) loadAudit(); });
socket.on('user:roleChanged', ({ userId, role }) => {
  if (currentUser && currentUser.id === userId) {
    if (role === 'deleted') { logout('Tu cuenta fue eliminada.'); }
    else { refreshAuthAndRoute(false); showToast('Tus permisos fueron actualizados.'); }
  }
});

init();