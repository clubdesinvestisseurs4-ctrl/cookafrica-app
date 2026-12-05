// ══════════════════════════════════════════════════════
//  COOK AFRICA — Application de gestion restaurant
//  Vanilla JS (ES modules) + Express API + Firebase
// ══════════════════════════════════════════════════════

// Configuration par site (multi-restaurant) — clé = hostname exact du domaine qui sert
// ce site. Tout hostname non listé (localhost, previews Vercel, etc.) retombe sur
// SITE_DEFAULT, qui reproduit le comportement d'avant l'ajout du multi-site.
// L'annuaire multi-site (voir DIRECTORY_ENABLED côté serveur) vit uniquement sur le
// backend "maison" — HOME_API_URL — mais le CORS de ce backend autorise déjà l'origine
// de chaque site (voir server/config/corsOrigins.js), donc "Gérer un autre site" appelle
// l'annuaire directement depuis n'importe quel site, sans détour par une reconnexion.
const HOME_API_URL = 'https://cookafrica-api.onrender.com';
// Filet de secours AWS Lambda — toujours chaud (voir server/template.yaml), pris le
// temps que Render se réveille. N'existe QUE pour le site par défaut (Côte d'Ivoire) :
// Dubaï reste sur Cloud Run seul, et localhost n'a pas besoin de secours.
const AWS_API_URL = 'https://xqlp5poieg.execute-api.eu-north-1.amazonaws.com';
const SITE_DEFAULT = {
  apiUrl:        HOME_API_URL, // Render (bascule temporaire — Cloud Run us-central1 en panne le 24/09)
  awsFallbackUrl: AWS_API_URL,
  currency: { label: 'FCFA', locale: 'fr-FR' },
  siteId:   'cote-divoire',
};
const SITE_CONFIG = {
  'localhost': { apiUrl: 'http://localhost:3001', currency: SITE_DEFAULT.currency, siteId: 'cote-divoire' },
  '127.0.0.1': { apiUrl: 'http://localhost:3001', currency: SITE_DEFAULT.currency, siteId: 'cote-divoire' },
  // Site Dubaï — Cloud Run (me-central1). Domaine sur un projet Vercel séparé
  // (cookafrica-dubai) : *.cookafrica-app.vercel.app n'est pas attribuable, seul le
  // nom exact d'un projet l'est — même code source, déployé comme second projet.
  'cookafrica-dubai.vercel.app': {
    apiUrl:   'https://cookafrica-api-dubai-667992371198.me-central1.run.app',
    currency: { label: 'USD', locale: 'en-US' },
    siteId:   'dubai',
  },
};
const SITE = SITE_CONFIG[window.location.hostname] || SITE_DEFAULT;
// Mutable : bascule vers SITE.awsFallbackUrl quand Render dort, revient sur SITE.apiUrl
// dès qu'il se réveille (voir initBackend, api(), startEventSource). Le temps réel (SSE)
// n'utilise JAMAIS cette variable, toujours SITE.apiUrl directement — AWS Lambda ne
// supporte pas les connexions persistantes (voir IS_LAMBDA côté serveur).
let API = SITE.apiUrl;
// Active le thème visuel du site (voir styles.css, [data-site="dubai"]) — posé au
// plus tôt pour que le tout premier rendu (splash screen) soit déjà dans la bonne
// couleur, pas seulement après un rafraîchissement.
document.documentElement.dataset.site = SITE.siteId;
setI18nLang(SITE.siteId === 'dubai' ? 'en' : 'fr'); // voir i18n.js, chargé avant ce module

// Cloud Run peut redémarrer à froid après une période d'inactivité → ping /health avec backoff exponentiel
// Max 6 tentatives : ~4s, 6s, 9s, 14s, 20s = 6 requêtes sur ~55s
// N'est plus utilisé que pour les sites SANS filet de secours AWS (Dubaï, localhost) —
// voir initBackend() pour le site par défaut, qui bascule sur AWS au lieu d'attendre.
async function wakeUpServer() {
  if (API.includes('localhost')) return;
  const statusEl = document.getElementById('splash-status');
  const delays = [0, 4000, 6000, 9000, 14000, 20000];
  for (let i = 0; i < delays.length; i++) {
    if (delays[i] > 0) await new Promise(r => setTimeout(r, delays[i]));
    try {
      const ctrl = new AbortController();
      const tid  = setTimeout(() => ctrl.abort(), 10000);
      const res  = await fetch(API + '/health', { signal: ctrl.signal });
      clearTimeout(tid);
      if (res.ok) { if (statusEl) statusEl.textContent = ''; return; }
    } catch { /* réseau ou timeout */ }
    if (statusEl) statusEl.textContent = t('splash.server_waking');
  }
  if (statusEl) statusEl.textContent = '';
}

// Démarrage : sur le site avec filet de secours (Render + AWS Lambda), un seul ping
// court suffit — si Render ne répond pas sous 4s, on bascule direct sur AWS (toujours
// chaud, jamais de redémarrage à froid) au lieu de bloquer l'écran de démarrage avec
// l'ancien backoff de ~55s. Le retour automatique sur Render se fait ensuite tout seul
// via le SSE (voir startEventSource) dès qu'il se reconnecte — voir directive du 26/09 :
// « le moment où Render dort, c'est AWS qui prend le relais, et quand Render se réveille,
// il switch automatiquement dessus » — le temps réel doit toujours rester sur Render.
async function initBackend() {
  if (API.includes('localhost')) return;
  if (!SITE.awsFallbackUrl) { await wakeUpServer(); return; }
  const statusEl = document.getElementById('splash-status');
  try {
    const ctrl = new AbortController();
    const tid  = setTimeout(() => ctrl.abort(), 4000);
    const res  = await fetch(SITE.apiUrl + '/health', { signal: ctrl.signal });
    clearTimeout(tid);
    if (res.ok) { if (statusEl) statusEl.textContent = ''; return; }
  } catch { /* Render dort encore — bascule ci-dessous */ }
  API = SITE.awsFallbackUrl;
  if (statusEl) statusEl.textContent = '';
}

const state = {
  token:   null,
  user:    null,
  menu:    [],
  commandes: [],
  factures:  [],
  stocks:    [],
  reservations: [],
  printTitle: 'Facture Cook Africa',
  utilisateurs: [],
  panier:    [],
  panierSource: 'sur-place',
  // Sur place / à emporter de la commande en cours de saisie, et de celle en modification.
  panierMode: { mode: 'sur-place', manuel: false },
  editMode:   { mode: 'sur-place', manuel: false, touche: false, role: null },
  panierSupplement: { coche: false, manuel: false, parentId: '' },
  parentCandidats: [],
  notifInterval:       null,
  dashInterval:        null,
  commandesInterval:   null,
  facturationInterval: null,
  wifiInterval:        null,
  eventSource:         null,
  sseConnected:        false,
  editFactureItems:    [],
  editCommandeItems:   [],
  payFactureItems:     null,
  modalResolvers:      {},
  // Code OTP de baisse de prix validé avec succès : mémorisé le temps de sa fenêtre
  // de validité pour éviter de le resaisir à chaque article baissé (voir askDiscountPin).
  discountOtp:         null,
  // Plats du catalogue ajoutés avec quantité au champ "Menu" d'une réservation — voir
  // addToResaMenu/renderResaMenuItems.
  resaMenuItems:        [],
  resaMenuBaseText:     '',
};

// Sélecteurs "rechercher un article" (panier, modification commande, modification
// facture) — initialisés une fois au démarrage, voir setupMenuSearchPicker().
let panierPicker, editcmdPicker, editfactPicker, resaMenuPicker;

// ─── Labels des rôles ─────────────────────────────────
const ROLE_LABELS = {
  admin:      t('utilisateurs.role_admin'),
  caissiere:  t('utilisateurs.role_caissiere'),
  serveur:    t('utilisateurs.role_serveur'),
  cuisiniere: t('utilisateurs.role_cuisiniere'),
  barman:     t('utilisateurs.role_barman'),
  'caissier-en-ligne': t('utilisateurs.role_caissier_en_ligne'),
};

// ─── Visibilité des pages par rôle ────────────────────
const PAGE_ROLES = {
  dashboard:      ['admin', 'caissiere', 'serveur', 'cuisiniere', 'barman', 'caissier-en-ligne'],
  commandes:      ['admin', 'serveur'],
  'commandes-en-ligne': ['admin', 'caissiere', 'caissier-en-ligne'],
  facturation:    ['admin', 'caissiere'],
  menu:           ['admin'],
  stocks:         [], // masqué pour l'instant (fonctionnalité conservée, pas utilisée) — voir index.html
  reservations:   ['admin'],
  rapports:       ['admin'],
  rentabilite:    ['admin'], // routes/rentabilite.js
  // Caissière : saisie des dépenses et versements d'hier et d'aujourd'hui, sans modifier ni
  // supprimer (vérifié côté serveur, routes/depenses.js et routes/versements.js).
  depenses:       ['admin', 'caissiere'],
  versements:     ['admin', 'caissiere'],
  'stock-boissons': ['admin'], // idem (routes/stock-boissons.js)
  fournitures:    ['admin', 'caissiere'], // idem (routes/fournitures.js)
  sessions:       ['admin'],
  utilisateurs:   ['admin'],
};

const PAGE_TITLES = {
  dashboard:      t('title.dashboard'),
  commandes:      t('title.commandes'),
  'commandes-en-ligne': t('title.commandes-en-ligne'),
  facturation:    t('title.facturation'),
  menu:           t('title.menu'),
  stocks:         t('title.stocks'),
  reservations:   t('title.reservations'),
  rapports:       t('title.rapports'),
  depenses:       t('title.depenses'),
  rentabilite:    "Rentabilité : où va l'argent",
  versements:     'Versements en banque',
  'stock-boissons': t('title.stock-boissons'),
  fournitures:    t('title.fournitures'),
  sessions:       t('title.sessions'),
  utilisateurs:   t('title.utilisateurs'),
};

// ─── Utilitaires ──────────────────────────────────────

// ─── File d'attente hors-ligne (Phase 1) ──────────────
// Si une requête de modification (POST/PUT/DELETE) ne peut pas joindre le
// serveur (réseau coupé), on la stocke en local au lieu de la perdre, et on
// la rejoue automatiquement dès que la connexion revient. Les GET ne sont
// jamais mis en file : ils n'ont rien à "rejouer", juste à réessayer plus tard.
const OFFLINE_QUEUE_KEY = 'ca_offline_queue';

function getOfflineQueue() {
  try { return JSON.parse(localStorage.getItem(OFFLINE_QUEUE_KEY) || '[]'); }
  catch { return []; }
}

function setOfflineQueue(queue) {
  localStorage.setItem(OFFLINE_QUEUE_KEY, JSON.stringify(queue));
  updateOfflineBadge();
}

function queueOfflineRequest(method, path, body) {
  const id = `${Date.now()}_${Math.random().toString(36).slice(2)}`;
  const queue = getOfflineQueue();
  queue.push({ id, method, path, body, createdAt: new Date().toISOString() });
  setOfflineQueue(queue);
  return id;
}

function updateOfflineBadge() {
  const badge = document.getElementById('offline-queue-badge');
  if (!badge) return;
  const n = getOfflineQueue().length;
  badge.style.display = n > 0 ? 'inline-flex' : 'none';
  badge.innerHTML = t('sys.offline_queue_pending', { n });
}

let flushingOfflineQueue = false;
async function flushOfflineQueue() {
  if (flushingOfflineQueue || !state.token) return;
  flushingOfflineQueue = true;
  try {
    let queue = getOfflineQueue();
    let synced = 0;
    while (queue.length > 0) {
      const item = queue[0];
      let res;
      try {
        const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${state.token}` };
        res = await fetchWithFailover(item.path, {
          method: item.method,
          headers,
          body: item.body !== null && item.body !== undefined ? JSON.stringify(item.body) : undefined,
        });
      } catch {
        break; // toujours hors-ligne (Render ET AWS injoignables) — on réessaiera au prochain tick
      }
      queue.shift();
      setOfflineQueue(queue);
      removePendingCommande(item.id); // que ça réussisse ou soit refusé, le placeholder local n'a plus lieu d'être
      if (res.ok) synced++;
      else toast(t('sys.offline_action_rejected'), 'warning');
      queue = getOfflineQueue();
    }
    if (synced > 0) {
      toast(t('sys.offline_synced', { n: synced }), 'success');
      handleSSEEvent('commandes'); // rafraîchit l'écran courant avec les données à jour
    }
  } finally {
    flushingOfflineQueue = false;
  }
}

window.addEventListener('online', flushOfflineQueue);
setInterval(flushOfflineQueue, 30_000);

// ─── Cache de lecture hors-ligne (données qui ne changent pas souvent) ──
// Chaque GET réussi est recopié en local ; si le réseau tombe, on relit la
// dernière copie connue au lieu de renvoyer un écran vide. Les écritures ne
// sont jamais servies depuis ce cache — seuls les GET en bénéficient.
const READ_CACHE_PREFIX = 'ca_cache::';

function setReadCache(path, data) {
  try {
    localStorage.setItem(READ_CACHE_PREFIX + path, JSON.stringify({ data, cachedAt: new Date().toISOString() }));
  } catch {}
}

function getReadCache(path) {
  try {
    const raw = localStorage.getItem(READ_CACHE_PREFIX + path);
    if (!raw) return null;
    const { data, cachedAt } = JSON.parse(raw);
    if (data && typeof data === 'object' && !Array.isArray(data)) data._cachedAt = cachedAt;
    return data;
  } catch { return null; }
}

// Vide le cache de lecture à la déconnexion : évite qu'un autre utilisateur
// du même appareil (tablette partagée cuisine/bar) voie les données du précédent.
function clearReadCache() {
  Object.keys(localStorage)
    .filter(k => k.startsWith(READ_CACHE_PREFIX))
    .forEach(k => localStorage.removeItem(k));
}

// ─── Commandes créées hors-ligne, affichées immédiatement ──────────────
// Une commande créée sans réseau n'a pas encore d'ID/numéro serveur (attribués
// séquentiellement côté API) : on l'affiche avec un id local le temps qu'elle
// soit rejouée par flushOfflineQueue(), corrélée à sa requête en file via _queueId.
const PENDING_COMMANDES_KEY = 'ca_pending_commandes';

function getPendingCommandes() {
  try { return JSON.parse(localStorage.getItem(PENDING_COMMANDES_KEY) || '[]'); }
  catch { return []; }
}

function addPendingCommande(commande) {
  const list = getPendingCommandes();
  list.push(commande);
  localStorage.setItem(PENDING_COMMANDES_KEY, JSON.stringify(list));
}

function removePendingCommande(queueId) {
  const list = getPendingCommandes().filter(c => c._queueId !== queueId);
  localStorage.setItem(PENDING_COMMANDES_KEY, JSON.stringify(list));
}

// Une commande affichée « en attente de synchro » dont la requête n'est plus dans la file ne
// partira jamais : sans ce nettoyage, elle restait affichée pour toujours, sans aucun bouton
// pour la retirer (2026-11-23).
function oublierCommandesFantomes() {
  const enFile = new Set(getOfflineQueue().map(i => i.id));
  const list = getPendingCommandes();
  const gardees = list.filter(c => enFile.has(c._queueId));
  if (gardees.length !== list.length) localStorage.setItem(PENDING_COMMANDES_KEY, JSON.stringify(gardees));
}

// Retirer une commande créée hors-ligne qui n'a pas encore été envoyée : elle n'existe que sur
// cet appareil. On la retire de la file pour qu'elle ne parte pas au retour du réseau.
window.retirerCommandeHorsLigne = async (queueId) => {
  if (!(await confirmDialog(t('commandes.retirer_hors_ligne_confirm'), { danger: true }))) return;
  setOfflineQueue(getOfflineQueue().filter(i => i.id !== queueId));
  removePendingCommande(queueId);
  toast(t('commandes.retiree_hors_ligne'), 'warning');
  if (state.currentPage === 'commandes-en-ligne') loadCommandesLigne(); else loadCommandes();
};

// Appelée quand une requête REST échoue (503 ou timeout). Site avec filet de secours :
// bascule immédiate sur AWS plutôt que d'attendre que Render se réveille — le retour
// automatique se fait via le SSE (voir startEventSource), jamais ici. Sans filet de
// secours (Dubaï, localhost) : comportement inchangé, on attend Render.
async function handleBackendDown() {
  if (SITE.awsFallbackUrl) { API = SITE.awsFallbackUrl; return; }
  await wakeUpServer();
}

// Pour les quelques appels qui ne passent pas par api() (connexion, avant tout token ;
// vidage de la file hors-ligne) : sans ça, un Render endormi pendant qu'on restait sur
// l'écran de connexion (pas de SSE tant qu'on n'est pas authentifié, donc aucun signal
// pour détecter le réveil) faisait échouer l'appel sans jamais essayer AWS — exact
// symptôme "Impossible de contacter le serveur" alors qu'AWS aurait pu répondre.
async function fetchWithFailover(path, opts = {}, timeoutMs = 6000) {
  const attempt = async () => {
    const ctrl = new AbortController();
    const tid  = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      return await fetch(API + path, { ...opts, signal: ctrl.signal });
    } finally {
      clearTimeout(tid);
    }
  };
  try {
    return await attempt();
  } catch (err) {
    if (SITE.awsFallbackUrl && API !== SITE.awsFallbackUrl) {
      API = SITE.awsFallbackUrl;
      return attempt();
    }
    throw err;
  }
}

async function api(path, opts = {}, _retry = false) {
  const method = (opts.method || 'GET').toUpperCase();
  try {
    const headers = { 'Content-Type': 'application/json' };
    if (state.token) headers['Authorization'] = `Bearer ${state.token}`;
    const controller = new AbortController();
    const tid = setTimeout(() => controller.abort(), 15000);
    const res = await fetch(API + path, { signal: controller.signal, headers, ...opts });
    clearTimeout(tid);
    if (res.status === 401) { logout(); return null; }
    if (res.status === 403) {
      try {
        const body = await res.json();
        if (body.error === 'wifi_restricted') { wifiLogout(); return null; }
      } catch {}
      return null;
    }
    if (res.status === 503 && !_retry) {
      await handleBackendDown();
      return api(path, opts, true);
    }
    if (res.status === 429) {
      toast(t('sys.too_many_requests'), 'warning');
      return null;
    }
    if (!res.ok) return null;
    const data = await res.json();
    if (method === 'GET') setReadCache(path, data);
    return data;
  } catch (err) {
    // Abandon par notre propre timeout (15s) : très probablement un redémarrage à
    // froid du serveur (offre gratuite Render) qui n'a pas eu le temps de répondre,
    // pas une vraie coupure réseau. Ce cas n'était traité que pour un 503 explicite
    // (ci-dessus) ; un timeout tombait directement ici et semblait "hors ligne" même
    // avec une connexion parfaite, y compris en pleine session (pas seulement au
    // premier chargement, déjà couvert par wakeUpServer() au démarrage).
    if (!_retry && err.name === 'AbortError') {
      await handleBackendDown();
      return api(path, opts, true);
    }
    if (method !== 'GET') {
      let body = null;
      try { body = opts.body ? JSON.parse(opts.body) : null; } catch {}
      const queueId = queueOfflineRequest(method, path, body);
      toast(t('sys.queued_offline'), 'warning');
      return { queued: true, queueId };
    }
    return getReadCache(path);
  }
}

// Écriture qui rapporte le message d'erreur du serveur (api() renvoie null sur un 4xx, ce qui
// cacherait « versement déjà enregistré », « date dans le futur »…). Hors ligne : api() met
// l'écriture en file d'attente comme partout ailleurs.
async function apiEcriture(path, opts = {}) {
  try {
    const headers = { 'Content-Type': 'application/json' };
    if (state.token) headers.Authorization = `Bearer ${state.token}`;
    const res = await fetch(API + path, { ...opts, headers });
    if (res.status === 401) { logout(); return null; }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) return { error: data.error === 'wifi_restricted' ? t('common.error') : (data.error || t('common.error')) };
    return data;
  } catch {
    return api(path, opts);
  }
}

function fmt(n)   { return `${Number(n || 0).toLocaleString(SITE.currency.locale)} ${SITE.currency.label}`; }
function fmtDate(iso) {
  if (!iso) return '—';
  try {
    const d = new Date(iso);
    return d.toLocaleString('fr-FR', { day:'2-digit', month:'2-digit', year:'numeric', hour:'2-digit', minute:'2-digit' });
  } catch { return iso; }
}
function fmtDateOnly(iso) {
  if (!iso) return '—';
  try {
    const d = new Date(iso + (iso.length === 10 ? 'T00:00:00' : ''));
    return d.toLocaleDateString('fr-FR');
  } catch { return iso; }
}
function today() { return new Date().toISOString().split('T')[0]; }

function showLoader()  { document.getElementById('loader').classList.remove('hidden'); }
function hideLoader()  { document.getElementById('loader').classList.add('hidden'); }

function hideSplash() {
  return new Promise(resolve => {
    const el = document.getElementById('splash-screen');
    if (!el || el.classList.contains('hidden')) { resolve(); return; }
    el.classList.add('spl-out');
    setTimeout(() => { el.classList.add('hidden'); resolve(); }, 720);
  });
}

function showWelcomeTransition(user) {
  return new Promise(resolve => {
    const el = document.getElementById('welcome-transition');
    document.getElementById('wt-name').textContent = user.nom;
    document.getElementById('wt-role').textContent = ROLE_LABELS[user.role] || user.role;
    // Icône différente selon le site — un repère visuel de plus, en plus du thème de
    // couleur (voir styles.css [data-site="dubai"]), pour bien sentir qu'on arrive
    // sur un autre établissement.
    document.getElementById('wt-bell-icon').className = SITE.siteId === 'dubai' ? 'fas fa-city' : 'fas fa-utensils';
    el.style.display = 'flex'; // écrase le style inline display:none
    el.classList.remove('wt-hide');
    el.classList.add('wt-show');
    setTimeout(() => {
      document.getElementById('login-screen').style.display = 'none';
      document.getElementById('app-screen').style.display   = 'flex';
      el.classList.remove('wt-show');
      el.classList.add('wt-hide');
      setTimeout(() => {
        el.classList.remove('wt-hide');
        el.style.display = 'none';
        resolve();
      }, 650);
    }, 1950);
  });
}

// Échappe le HTML pour éviter les injections XSS via des champs saisis par les utilisateurs
// (note, tableNumero, etc.) avant insertion dans innerHTML.
function escapeHtml(str) {
  if (str === null || str === undefined) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function toast(msg, type = 'info') {
  const icons = { success: 'check-circle', error: 'times-circle', warning: 'exclamation-triangle', info: 'info-circle' };
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  el.innerHTML = `<i class="fas fa-${icons[type] || 'info-circle'}"></i>${msg}`;
  document.getElementById('toast-container').appendChild(el);
  setTimeout(() => el.remove(), 3500);
}

function badgeStatus(statut) {
  const labels = {
    'en-attente':    t('commandes.badge_en_attente'),
    'en-preparation':t('commandes.badge_en_preparation'),
    'prete':         t('commandes.badge_prete'),
    'servie':        t('commandes.badge_servie'),
    'annulee':       t('commandes.badge_annulee'),
    'payee':         t('facturation.badge_payee'),
    'partielle':     t('facturation.badge_partielle'),
  };
  return `<span class="badge-status ${statut}">${labels[statut] || statut}</span>`;
}

// Distingue une commande en ligne passée par le client lui-même (commander.html)
// de celle créée par la caissière/l'admin depuis l'écran "Commandes en Ligne".
function badgeQui(c) {
  if (c.source !== 'en-ligne') return '';
  return c.commandeClient
    ? `<span style="background:#FFF3E0;color:#E65100;border:1px solid #FFCC80;border-radius:12px;padding:1px 7px;font-size:.68rem;font-weight:600;white-space:nowrap"><i class="fas fa-user"></i> ${t('commandes.badge_qui_client')}</span>`
    : `<span style="background:#E3F2FD;color:#0d47a1;border:1px solid #90CAF9;border-radius:12px;padding:1px 7px;font-size:.68rem;font-weight:600;white-space:nowrap"><i class="fas fa-cash-register"></i> ${t('commandes.badge_qui_caisse')}</span>`;
}

// Sur place / à emporter, renseigné sur toutes les commandes depuis le 2026-11-01 (voir
// modeParDefaut côté serveur). "estimé" = classement rétroactif d'une ancienne commande
// (scripts/migrate-mode-consommation.js), à distinguer d'un choix fait à la prise de commande.
function badgeMode(c) {
  if (!c.modeConsommation) return '';
  const estime = c.modeEstime ? ` <em style="font-weight:400">(${t('mode.estime')})</em>` : '';
  return c.modeConsommation === 'sur-place'
    ? `<span style="background:#EDE7F6;color:#4527A0;border:1px solid #B39DDB;border-radius:12px;padding:1px 7px;font-size:.68rem;font-weight:600;white-space:nowrap"><i class="fas fa-utensils"></i> ${t('commandes.badge_mode_sur_place')}${estime}</span>`
    : `<span style="background:#E0F2F1;color:#00695C;border:1px solid #80CBC4;border-radius:12px;padding:1px 7px;font-size:.68rem;font-weight:600;white-space:nowrap"><i class="fas fa-shopping-bag"></i> ${t('commandes.badge_mode_a_emporter')}${estime}</span>`;
}

// Miroir client de modeParDefaut (server/utils/commandes.js) : sert uniquement à
// PRÉ-SÉLECTIONNER le bouton — le serveur réapplique la même règle de son côté.
const MOTS_SUR_PLACE = ['boisson', 'buffet'];
function modeParDefautClient(role, items) {
  if (role === 'serveur') return 'sur-place';
  const norm = (s) => String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
  const surPlace = (items || []).some(i => MOTS_SUR_PLACE.some(m => norm(`${i.categorie} ${i.nom}`).includes(m)));
  return surPlace ? 'sur-place' : 'a-emporter';
}

// Sélecteur à deux boutons. `ctrl` = { mode, manuel } : tant que `manuel` est faux, le mode
// suit la règle (recalculé à chaque changement d'articles) ; un clic le fige.
function renderModeToggle(toggleId, hintId, ctrl, role) {
  document.querySelectorAll(`#${toggleId} button`).forEach(b => {
    b.classList.toggle('active', b.dataset.mode === ctrl.mode);
  });
  const hint = document.getElementById(hintId);
  if (!hint) return;
  hint.textContent = ctrl.manuel ? t('mode.hint_manuel')
    : role === 'serveur' ? t('mode.hint_serveur') : t('mode.hint_auto');
}

// Supplément (riz, boisson redemandés après facturation) : miroir client de
// estSupplementAuto (server/utils/commandes.js), pour pré-cocher la case seulement.
function estSupplementClient(items) {
  const norm = (s) => String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
  return (items || []).length > 0 && items.every(i => !norm(i.nom).includes('buffet')
    && (norm(i.categorie).includes('accompagnement') || norm(i.categorie).includes('boisson')));
}

function badgeSupplement(c) {
  if (c.supplement !== true) return '';
  const texte = c.commandeParentNumero
    ? t('supplement.badge_de', { numero: escapeHtml(c.commandeParentNumero) }) : t('supplement.badge');
  return `<span style="background:#FFF8E1;color:#8D6E00;border:1px solid #FFE082;border-radius:12px;padding:1px 7px;font-size:.68rem;font-weight:600;white-space:nowrap"><i class="fas fa-plus-circle"></i> ${texte}</span>`;
}

// Commandes d'un jour auxquelles rattacher un supplément (pas les annulées, pas les
// suppléments eux-mêmes), les plus récentes d'abord.
async function chargerParentCandidats(date, exclureId) {
  const liste = await api(`/api/commandes?date=${encodeURIComponent(date)}`);
  return (Array.isArray(liste) ? liste : [])
    .filter(c => c.statut !== 'annulee' && c.supplement !== true && c.id !== exclureId)
    .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
}

function optionsParent(candidats, selectedId) {
  const libelle = (c) => {
    const qui = c.tableNumero ? `${t('commandes.table_label')} ${c.tableNumero}`
      : [c.clientPrenom, c.clientNom].filter(Boolean).join(' ');
    const mode = c.modeConsommation ? t(c.modeConsommation === 'sur-place' ? 'mode.sur_place' : 'mode.a_emporter') : '';
    const heure = c.createdAt ? new Date(c.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '';
    return [c.numero, heure, qui, fmt(c.total), mode].filter(Boolean).join(' · ');
  };
  const vide = candidats.length ? t('supplement.non_rattache') : t('supplement.aucune_commande');
  return `<option value="">${escapeHtml(vide)}</option>` + candidats.map(c =>
    `<option value="${c.id}"${c.id === selectedId ? ' selected' : ''}>${escapeHtml(libelle(c))}</option>`).join('');
}

// Case "supplément" + liste des commandes d'origine du formulaire de nouvelle commande.
// Un supplément rattaché prend le type (sur place / à emporter) de sa commande d'origine.
function renderPanierSupplement() {
  const s = state.panierSupplement;
  if (!s.manuel) s.coche = estSupplementClient(state.panier);
  document.getElementById('cmd-supplement').checked = s.coche;
  document.getElementById('cmd-supplement-hint').textContent = s.coche
    ? t(s.manuel ? 'supplement.hint_manuel' : 'supplement.hint_auto') : '';
  document.getElementById('cmd-parent-wrap').style.display = s.coche ? '' : 'none';
  const select = document.getElementById('cmd-parent');
  select.innerHTML = optionsParent(state.parentCandidats, s.parentId);

  const parent = s.coche && state.parentCandidats.find(c => c.id === s.parentId);
  if (parent?.modeConsommation) {
    state.panierMode = { mode: parent.modeConsommation, manuel: true };
    renderModeToggle('cmd-mode-toggle', 'cmd-mode-hint', state.panierMode, state.user?.role);
    document.getElementById('cmd-mode-hint').textContent = t('mode.hint_parent', { numero: parent.numero });
  }
}

async function rechargerParentCandidats() {
  const date = document.getElementById('cmd-date-input')?.value || today();
  state.parentCandidats = await chargerParentCandidats(date);
  if (!state.parentCandidats.some(c => c.id === state.panierSupplement.parentId)) state.panierSupplement.parentId = '';
  renderPanierSupplement();
}

function bindModeToggle(toggleId, onPick) {
  document.querySelectorAll(`#${toggleId} button`).forEach(b => {
    b.addEventListener('click', () => onPick(b.dataset.mode));
  });
}

// Lien vers la localisation du client livreur. Sur Android, le lien geo:
// déclenche le sélecteur natif "Ouvrir avec" (Maps, Waze, appli de
// livraison...) dès le clic — pas la feuille de partage. Ailleurs (iOS,
// desktop), on retombe sur le lien Google Maps classique.
function localisationHref(loc) {
  if (!loc) return null;
  return /Android/i.test(navigator.userAgent) ? `geo:${loc.lat},${loc.lng}?q=${loc.lat},${loc.lng}` : loc.mapsUrl;
}

// ─── Auth ──────────────────────────────────────────────

function showLogoutTransition() {
  return new Promise(resolve => {
    const el = document.getElementById('logout-transition');
    document.getElementById('lt-name').textContent = state.user?.nom ?? '';
    el.style.opacity = '0';
    el.style.display = 'flex';
    el.style.transition = 'opacity .32s ease';
    void el.offsetWidth; // force reflow pour déclencher la transition CSS
    el.style.opacity = '1';
    setTimeout(() => {
      el.style.opacity = '0';
      setTimeout(() => {
        el.style.display = 'none';
        el.style.transition = '';
        resolve();
      }, 380);
    }, 950);
  });
}

async function logout(animate = false) {
  if (animate) await showLogoutTransition();
  if (state.token) api('/api/auth/logout', { method: 'POST' }).catch(() => {});
  state.token = null; state.user = null;
  localStorage.removeItem('ca_token');
  localStorage.removeItem('ca_user');
  clearStoredDirectorySession();
  clearReadCache();
  clearIntervals();
  document.getElementById('app-screen').style.display = 'none';
  document.getElementById('login-screen').style.display = 'flex';
}

function wifiLogout() {
  toast(t('login.wifi_auto_logout'), 'warning');
  state.token = null; state.user = null;
  localStorage.removeItem('ca_token');
  localStorage.removeItem('ca_user');
  clearStoredDirectorySession();
  clearReadCache();
  clearIntervals();
  document.getElementById('app-screen').style.display = 'none';
  document.getElementById('login-screen').style.display = 'flex';
}

async function checkWifi() {
  if (!state.token || state.user?.role === 'admin') return;
  await api('/api/auth/check-wifi');
  // Si hors Wi-Fi, api() détecte le 403 wifi_restricted et appelle wifiLogout().
}

function clearIntervals() {
  clearInterval(state.notifInterval);
  clearInterval(state.dashInterval);
  clearInterval(state.commandesInterval);
  clearInterval(state.facturationInterval);
  clearInterval(state.wifiInterval);
  if (state.eventSource) { state.eventSource.close(); state.eventSource = null; }
  state.sseConnected = false;
}

async function loginFlow(token, user, skipWelcome = false) {
  state.token = token;
  state.user  = user;
  localStorage.setItem('ca_token', token);
  localStorage.setItem('ca_user', JSON.stringify(user));

  document.getElementById('sidebar-user-name').textContent = user.nom;
  document.getElementById('sidebar-user-role').textContent = ROLE_LABELS[user.role] || user.role;
  // Site Dubaï désactivé (16/11/2026, serveur Google Cloud arrêté) : un seul site actif,
  // le bouton « Gérer un autre site » n'a plus de destination — remettre la condition
  // `user.role === 'admin'` le jour où un second site revient.
  document.getElementById('switch-site-btn').style.display = 'none';
  applyRoleNav();
  updateOfflineBadge();
  flushOfflineQueue();
  navigateTo(defaultPage());
  startPolling();

  if (skipWelcome) {
    document.getElementById('login-screen').style.display = 'none';
    document.getElementById('app-screen').style.display   = 'flex';
  } else {
    await showWelcomeTransition(user);
  }
  hideLoader();
  traiterBonEnAttente();
}

function defaultPage() {
  const role = state.user?.role;
  if (role === 'serveur')    return 'commandes';
  if (role === 'caissiere')  return 'facturation';
  if (role === 'caissier-en-ligne') return 'commandes-en-ligne';
  return 'dashboard'; // admin, cuisiniere, barman (écrans cuisine/bar coupés pour l'instant)
}

function applyRoleNav() {
  const role = state.user?.role;
  document.querySelectorAll('.nav-item[data-page]').forEach(el => {
    const page = el.dataset.page;
    const allowed = PAGE_ROLES[page] || [];
    el.style.display = allowed.includes(role) ? 'flex' : 'none';
  });
  // Cacher les labels de section si tous les items sont masqués
  const sections = document.querySelectorAll('.nav-section-label');
  sections.forEach(label => {
    let next = label.nextElementSibling;
    let hasVisible = false;
    while (next && !next.classList.contains('nav-section-label')) {
      if (next.style.display !== 'none') hasVisible = true;
      next = next.nextElementSibling;
    }
    label.style.display = hasVisible ? 'block' : 'none';
  });
}

// ─── Bascule multi-site (admin) ────────────────────────────────────────────────
// Utilise fetch() directement (pas api()) : api() avale le corps d'erreur sur les
// réponses non-2xx et mettrait tout échec en file d'attente hors-ligne — inadapté
// à un flux de connexion interactif, même raison que le formulaire de login normal.
//
// Chaque bascule est une vraie navigation vers une autre origine (voir
// confirmSwitchSite), qui efface tout l'état JS — sans mémorisation, le mot de passe
// d'annuaire serait redemandé à CHAQUE bascule, même deux fois de suite. On mémorise
// donc la session d'annuaire dans localStorage (même principe que ca_token pour la
// session normale) : jeton de faible privilège, ne permet que de lister les sites
// accessibles et d'obtenir un jeton de bascule pour l'un d'eux — jamais d'agir
// directement sur des données métier. Durée de vie alignée sur la session normale
// (12h côté serveur, voir signDirectorySession).
const DIRECTORY_TOKEN_KEY = 'ca_directory_token';
const DIRECTORY_SITES_KEY = 'ca_directory_sites';

function getStoredDirectorySession() {
  const token = localStorage.getItem(DIRECTORY_TOKEN_KEY);
  const sitesJson = localStorage.getItem(DIRECTORY_SITES_KEY);
  if (!token || !sitesJson) return null;
  try {
    const payload = JSON.parse(atob(token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')));
    if (!payload.exp || payload.exp * 1000 <= Date.now()) return null;
    return { token, sites: JSON.parse(sitesJson) };
  } catch {
    return null;
  }
}

function clearStoredDirectorySession() {
  localStorage.removeItem(DIRECTORY_TOKEN_KEY);
  localStorage.removeItem(DIRECTORY_SITES_KEY);
}

window.openSwitchSite = async () => {
  document.getElementById('switch-site-pick-error').style.display = 'none';
  document.getElementById('switch-site-step-login').style.display = 'none';
  document.getElementById('switch-site-step-pick').style.display  = 'none';
  document.getElementById('btn-switch-site-login').style.display  = 'none';
  openModal('switch-site');

  const stored = getStoredDirectorySession();
  if (stored) {
    state.switchSiteDirectoryToken = stored.token;
    showSwitchSitePickStep(stored.sites);
    return;
  }

  // La session déjà active sur CE site suffit à prouver l'identité de l'admin —
  // inutile de redemander un mot de passe, quel que soit le site où l'on se trouve.
  // Marche dans les deux sens : chaque site vérifie son propre jeton localement
  // (son propre JWT_SECRET), puis va chercher la liste des sites accessibles auprès
  // du site maison — directement s'il L'EST, sinon via un aller-retour serveur-à-
  // serveur protégé par un secret que le navigateur ne voit jamais (voir
  // GET /api/auth/directory-sites côté serveur).
  if (state.token) {
    showLoader();
    try {
      const res = await fetch(`${API}/api/auth/directory-sites`, {
        headers: { Authorization: `Bearer ${state.token}` },
      });
      if (res.ok) {
        const data = await res.json();
        state.switchSiteDirectoryToken = data.directoryToken;
        localStorage.setItem(DIRECTORY_TOKEN_KEY, data.directoryToken);
        localStorage.setItem(DIRECTORY_SITES_KEY, JSON.stringify(data.sites || []));
        hideLoader();
        showSwitchSitePickStep(data.sites);
        return;
      }
    } catch { /* silencieux — retombe sur le formulaire de mot de passe ci-dessous */ }
    hideLoader();
  }

  showSwitchSiteLoginStep();
};

function showSwitchSiteLoginStep() {
  document.getElementById('switch-site-username').value = '';
  document.getElementById('switch-site-password').value = '';
  document.getElementById('switch-site-login-error').style.display = 'none';
  document.getElementById('switch-site-step-login').style.display = 'block';
  document.getElementById('switch-site-step-pick').style.display  = 'none';
  document.getElementById('btn-switch-site-login').style.display  = 'inline-flex';
  state.switchSiteDirectoryToken = null;
}

function showSwitchSitePickStep(sites) {
  // Inutile de proposer de "basculer" vers le site déjà affiché.
  renderSwitchSiteList((sites || []).filter(s => s.siteId !== SITE.siteId && s.siteId !== 'dubai'));
  document.getElementById('switch-site-step-login').style.display = 'none';
  document.getElementById('switch-site-step-pick').style.display  = 'block';
  document.getElementById('btn-switch-site-login').style.display  = 'none';
}

async function submitSwitchSiteLogin() {
  const username = document.getElementById('switch-site-username').value.trim();
  const password = document.getElementById('switch-site-password').value;
  const errEl = document.getElementById('switch-site-login-error');
  errEl.style.display = 'none';
  if (!username || !password) {
    errEl.textContent = t('modal.switch_identifiants_requis');
    errEl.style.display = 'block';
    return;
  }

  const btn = document.getElementById('btn-switch-site-login');
  btn.disabled = true;
  try {
    // Toujours vers le backend "maison" (là où vit l'annuaire), jamais vers le site
    // actuellement affiché — son CORS autorise déjà l'origine de chaque site.
    const res = await fetch(`${HOME_API_URL}/api/directory/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password }),
    });
    const data = await res.json();
    if (!res.ok || !data.directoryToken) {
      errEl.textContent = data.error || t('modal.switch_identifiants_invalides');
      errEl.style.display = 'block';
      return;
    }

    state.switchSiteDirectoryToken = data.directoryToken;
    localStorage.setItem(DIRECTORY_TOKEN_KEY, data.directoryToken);
    localStorage.setItem(DIRECTORY_SITES_KEY, JSON.stringify(data.sites || []));
    showSwitchSitePickStep(data.sites);
  } catch {
    errEl.textContent = t('modal.switch_serveur_inaccessible');
    errEl.style.display = 'block';
  } finally {
    btn.disabled = false;
  }
}

function renderSwitchSiteList(sites) {
  const container = document.getElementById('switch-site-list');
  if (sites.length === 0) {
    container.innerHTML = `<p style="color:var(--gray);font-size:.85rem">${t('modal.switch_no_site')}</p>`;
  } else {
    container.innerHTML = sites.map(s => `
      <button type="button" class="btn btn-secondary" style="width:100%;margin-bottom:8px;justify-content:flex-start"
        onclick="confirmSwitchSite('${s.siteId}')">
        <i class="fas fa-store"></i> ${escapeHtml(s.label)}
      </button>`).join('');
  }
  container.innerHTML += `
    <button type="button" id="switch-site-forget" style="background:none;border:none;color:var(--gray);font-size:.8rem;cursor:pointer;padding:4px 0">
      ${t('modal.switch_forget')}
    </button>`;
  document.getElementById('switch-site-forget').addEventListener('click', () => {
    clearStoredDirectorySession();
    showSwitchSiteLoginStep();
  });
}

window.confirmSwitchSite = async (siteId) => {
  const errEl = document.getElementById('switch-site-pick-error');
  errEl.style.display = 'none';

  // Des écritures locales en attente rejoueraient sur le mauvais backend une fois la
  // connexion revenue — on bloque la bascule plutôt que de risquer une corruption.
  if (getOfflineQueue().length > 0 || getPendingCommandes().length > 0) {
    errEl.textContent = t('modal.switch_offline_blocked');
    errEl.style.display = 'block';
    return;
  }

  showLoader();
  try {
    const res = await fetch(`${HOME_API_URL}/api/directory/switch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ directoryToken: state.switchSiteDirectoryToken, siteId }),
    });
    const data = await res.json();
    if (!res.ok || !data.switchToken) {
      errEl.textContent = data.error || t('modal.switch_erreur');
      errEl.style.display = 'block';
      return;
    }

    // Même nettoyage que logout()/wifiLogout() : évite qu'un cache de lecture du
    // site précédent (clé par chemin, pas par site) s'affiche un instant sur le
    // nouveau site avant le premier vrai chargement de données.
    clearReadCache();
    window.location.href = `${data.appUrl}/#switchToken=${encodeURIComponent(data.switchToken)}`;
  } catch {
    errEl.textContent = t('modal.switch_serveur_inaccessible');
    errEl.style.display = 'block';
  } finally {
    hideLoader();
  }
};

// Consomme un #switchToken=... présent dans l'URL au chargement (atterrissage après
// une bascule) — retourne true si un tel jeton a été traité (avec succès ou non),
// pour que l'appelant sache s'il doit court-circuiter la restauration normale de
// session (ca_token). Nettoie le fragment d'URL avant tout, qu'il soit valide ou non.
async function consumeSwitchToken() {
  const hash = window.location.hash;
  if (!hash.startsWith('#switchToken=')) return false;

  const switchToken = decodeURIComponent(hash.slice('#switchToken='.length));
  history.replaceState(null, '', window.location.pathname + window.location.search);

  try {
    const res = await fetch(`${API}/api/auth/exchange-switch-token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ switchToken }),
    });
    const data = await res.json();
    if (res.ok && data.token) {
      await hideSplash();
      await loginFlow(data.token, data.user);
    } else {
      await hideSplash();
      hideLoader();
      toast(data.error || t('modal.switch_echec'), 'error');
    }
  } catch {
    await hideSplash();
    hideLoader();
    toast(t('modal.switch_echec_finalisation'), 'error');
  }
  return true;
}

// ─── Navigation ────────────────────────────────────────

function navigateTo(page) {
  if (!PAGE_ROLES[page]?.includes(state.user?.role)) return;

  document.querySelectorAll('.page').forEach(s => s.classList.remove('active'));
  document.querySelectorAll('.nav-item').forEach(a => a.classList.remove('active'));

  const section = document.getElementById(`page-${page}`);
  if (section) section.classList.add('active');

  const navItem = document.querySelector(`.nav-item[data-page="${page}"]`);
  if (navItem) navItem.classList.add('active');

  document.getElementById('page-title').textContent = PAGE_TITLES[page] || page;
  state.currentPage = page;

  const loaders = {
    dashboard:    loadDashboard,
    commandes:    loadCommandes,
    'commandes-en-ligne': loadCommandesLigne,
    facturation:  loadFactures,
    menu:         loadMenu,
    stocks:       loadStocks,
    reservations: loadReservations,
    rapports:     initRapportPeriode,
    depenses:     loadDepenses,
    rentabilite:  initRentabilite,
    versements:   loadVersements,
    'stock-boissons': loadStockBoissons,
    fournitures:  loadFournitures,
    sessions:     loadSessions,
    utilisateurs: () => { loadUtilisateurs(); loadWifiConfig(); loadDiscountOtpStatus(); },
  };
  if (loaders[page]) loaders[page]();
}

// ─── Date header ───────────────────────────────────────

function updateDateBadge() {
  const el = document.getElementById('header-date');
  el.textContent = new Date().toLocaleDateString('fr-FR', {
    weekday: 'long', day: 'numeric', month: 'long', year: 'numeric'
  });
}

// ─── Temps réel : SSE + fallback polling ───────────────

// Appelé à chaque événement SSE reçu du serveur.
// Le serveur envoie uniquement le type (ex. "commandes") — jamais de données brutes.
// Le client rafraîchit sa page courante en appelant l'API (qui tape le cache en mémoire).
function handleSSEEvent(type) {
  const page = state.currentPage;
  if (!page) return;

  if (type === '_reconnect') {
    // Reconnexion après coupure — resynchroniser la page courante
    const reloaders = {
      commandes:   loadCommandes,
      'commandes-en-ligne': loadCommandesLigne,
      facturation: loadFactures,
      dashboard:   loadDashboard,
      stocks:      loadStocks,
      reservations: loadReservations,
    };
    reloaders[page]?.();
    if (page === 'fournitures') loadFournitures(); else loadAlertesFournitures(true);
    // Le badge notifications n'est pas lié à une page précise (visible partout pour
    // l'admin) : une notification manquée pendant la coupure ne serait jamais
    // rattrapée par les reloaders ci-dessus, qui ne resynchronisent que la page
    // affichée. Un seul appel ponctuel à la reconnexion, pas un polling récurrent —
    // coût quota négligeable (une notification tient dans le cache serveur 60s de
    // toute façon, donc souvent déjà à zéro lecture Firestore).
    if (state.user?.role === 'admin') loadNotifBadge();
    return;
  }

  if (type === 'commandes') {
    if      (page === 'commandes')   loadCommandes();
    else if (page === 'commandes-en-ligne') loadCommandesLigne();
    else if (page === 'facturation') loadFactures();
    else if (page === 'dashboard')   loadDashboard();
  }
  if (type === 'factures') {
    if      (page === 'facturation') loadFactures();
    else if (page === 'dashboard')   loadDashboard();
  }
  if (type === 'stocks') {
    if (page === 'stocks') loadStocks();
  }
  if (type === 'reservations') {
    if (page === 'reservations') loadReservations();
  }
  if (type === 'fournitures') {
    if (page === 'fournitures') loadFournitures();
    else loadAlertesFournitures(true); // pastille du menu et carte du tableau de bord
  }
  if (type === 'notifications' && state.user?.role === 'admin') {
    loadNotifBadge();
  }
}

// Le SSE peut se reconnecter dès que Render répond à N'IMPORTE QUELLE requête, y
// compris pendant les tout premiers instants d'un réveil à froid — mais un rebascule
// "à l'aveugle" sur ce seul signal a déjà laissé l'app sans accès aux données un court
// instant (Render accepte la connexion SSE avant que le reste ne soit vraiment prêt à
// servir des lectures). On confirme donc par un vrai /health avant de rebasculer les
// appels REST, avec quelques tentatives rapprochées ; si ça ne confirme pas, on reste
// sur AWS et on retentera à la prochaine reconnexion SSE plutôt que de forcer un trou.
let _confirmingRender = false;
async function confirmRenderReadyThenSwitch() {
  if (_confirmingRender || API === SITE.apiUrl) return;
  _confirmingRender = true;
  try {
    for (let i = 0; i < 3; i++) {
      try {
        const ctrl = new AbortController();
        const tid  = setTimeout(() => ctrl.abort(), 3000);
        const res  = await fetch(SITE.apiUrl + '/health', { signal: ctrl.signal });
        clearTimeout(tid);
        if (res.ok) { API = SITE.apiUrl; return; }
      } catch { /* pas encore prêt, on retente */ }
      await new Promise(r => setTimeout(r, 1500));
    }
  } finally {
    _confirmingRender = false;
  }
}

function startEventSource() {
  if (!state.token || state.eventSource) return;
  // Toujours SITE.apiUrl (Render), jamais la variable API (qui peut pointer sur AWS) :
  // AWS Lambda ferme /api/events immédiatement (voir IS_LAMBDA côté serveur), le temps
  // réel doit rester sur Render en permanence — voir directive du 26/09.
  const es = new EventSource(`${SITE.apiUrl}/api/events?token=${encodeURIComponent(state.token)}`);
  state.eventSource = es;

  es.onmessage = (e) => {
    try {
      const { type } = JSON.parse(e.data);
      if (type === 'connected') {
        if (state.sseConnected) handleSSEEvent('_reconnect'); // reconnexion
        state.sseConnected = true;
        // Render s'est réveillé (ou n'a jamais dormi) : on rebascule les appels REST
        // dessus, mais seulement une fois confirmé (voir confirmRenderReadyThenSwitch).
        if (SITE.awsFallbackUrl) confirmRenderReadyThenSwitch();
        return;
      }
      handleSSEEvent(type);
    } catch {}
  };

  es.onerror = () => {
    state.sseConnected = false;
    // Render vient de tomber (ou de s'endormir) : bascule immédiate des appels REST sur
    // AWS, sans attendre un 503/timeout de l'appel suivant.
    if (SITE.awsFallbackUrl && API !== SITE.awsFallbackUrl) API = SITE.awsFallbackUrl;
  };
  // EventSource se reconnecte automatiquement — pas besoin de logique manuelle
}

function startPolling() {
  const role = state.user?.role;
  updateDateBadge();
  setInterval(updateDateBadge, 60_000);

  // Démarrer la connexion SSE temps réel (tous les rôles)
  startEventSource();
  loadAlertesFournitures(true); // pastille « à racheter » du menu, dès la connexion

  // ── Fallback polling — ne se déclenche VRAIMENT que si le SSE est down ──
  // (state.sseConnected === false). Tant que le temps réel fonctionne, ces
  // intervalles ne font rien : évite de doubler chaque mise à jour SSE avec
  // une requête HTTP inutile toutes les 30 s sur chaque poste ouvert.
  const POLL_MS = 45_000;

  state.dashInterval = setInterval(() => {
    if (!state.sseConnected && state.currentPage === 'dashboard') loadDashboard();
  }, POLL_MS);

  // Serveur — actualisation commandes (secours si SSE down)
  if (role === 'admin' || role === 'serveur') {
    state.commandesInterval = setInterval(() => {
      if (!state.sseConnected && state.currentPage === 'commandes') loadCommandes();
    }, POLL_MS);
  }

  // Caissière / caissier en ligne — actualisation facturation + commandes en ligne (secours si SSE down)
  if (role === 'admin' || role === 'caissiere' || role === 'caissier-en-ligne') {
    state.facturationInterval = setInterval(() => {
      if (state.sseConnected) return;
      if      (state.currentPage === 'facturation')        loadFactures();
      else if (state.currentPage === 'commandes-en-ligne')  loadCommandesLigne();
    }, POLL_MS);
  }

  // Notifications — admin seulement. Le SSE déclenche déjà loadNotifBadge() en
  // temps réel à chaque notification (voir handleSSEEvent, type 'notifications') :
  // secours si SSE down uniquement, comme les autres intervalles ci-dessus — avant,
  // ce polling tournait sans condition, en double du SSE, toute la journée.
  if (role === 'admin') {
    loadNotifBadge();
    state.notifInterval = setInterval(() => {
      if (!state.sseConnected) loadNotifBadge();
    }, 60_000);
  }

  // Vérification Wi-Fi — non-admin seulement (admin peut se connecter depuis n'importe où)
  if (role !== 'admin') {
    state.wifiInterval = setInterval(checkWifi, 30_000);
  }
}

// ─── DASHBOARD ─────────────────────────────────────────

async function loadDashboard() {
  const data = await api('/api/stats/dashboard');
  if (!data) return;

  document.getElementById('stat-commandes-jour').textContent    = data.commandesJour ?? '—';
  document.getElementById('stat-commandes-actives').textContent = data.commandesActives ?? '—';
  document.getElementById('stat-revenus-jour').textContent      = fmt(data.revenusJour);
  document.getElementById('stat-total-plats').textContent       = fmt(data.totalPlats);
  document.getElementById('stat-total-boissons').textContent    = fmt(data.totalBoissons);

  // Commandes actives
  const actives = document.getElementById('dash-commandes-actives');
  if (!data.commandesRecentes || data.commandesRecentes.length === 0) {
    actives.innerHTML = '<div class="empty-state"><i class="fas fa-check-circle"></i><p>Aucune commande en cours</p></div>';
  } else {
    actives.innerHTML = data.commandesRecentes.map(c => `
      <div class="list-item">
        <div>
          <strong>${c.numero}</strong>
          ${c.tableNumero ? `<span style="color:var(--gray);font-size:.78rem"> – ${escapeHtml(c.tableNumero)}</span>` : ''}
        </div>
        <div style="display:flex;align-items:center;gap:8px">
          <span style="font-size:.78rem;color:var(--gray)">${fmt(c.total)}</span>
          ${badgeStatus(c.statut)}
        </div>
      </div>`).join('');
  }

  // Activité
  const activite = document.getElementById('dash-activite');
  const parStatut = data.commandesParStatut || {};
  activite.innerHTML = `
    <div class="list-item"><span>📝 Chez le serveur</span><strong>${parStatut['en-attente'] || 0}</strong></div>
    <div class="list-item"><span>💳 En caisse</span><strong>${parStatut['en-preparation'] || 0}</strong></div>
    <div class="list-item"><span>✅ Servies aujourd'hui</span><strong>${parStatut['servie'] || 0}</strong></div>
  `;
  loadAlertesFournitures();

}

// ─── COMMANDES ─────────────────────────────────────────

// Des commandes d'un jour précédent encore « en cours » : le tableau de bord les compte, mais
// la page Commandes, ouverte sur aujourd'hui, ne les montrait pas — impossible de les annuler
// ou de les servir (2026-11-23). Le bandeau les signale et ouvre la vue qui les liste toutes.
// Le nombre vient du tableau de bord, déjà calculé et en cache côté serveur.
async function afficherBandeauCommandesAnciennes(commandes, date, toutesActives) {
  const el = document.getElementById('cmd-anciennes-actives');
  if (!el) return;
  if (toutesActives) {
    el.innerHTML = `<i class="fas fa-history"></i> ${t('commandes.vue_toutes_actives')}
      <button class="btn btn-secondary btn-sm" onclick="voirCommandesDuJour()">${t('commandes.revenir_jour')}</button>`;
    el.style.display = 'flex';
    return;
  }
  if (date !== today()) { el.style.display = 'none'; return; }
  const stats = await api('/api/stats/dashboard');
  const duJour = commandes.filter(c => c.date === today() && ['en-attente', 'en-preparation'].includes(c.statut)).length;
  const anciennes = Math.max(0, (stats?.commandesActives ?? 0) - duJour);
  if (anciennes === 0) { el.style.display = 'none'; return; }
  el.innerHTML = `<i class="fas fa-exclamation-triangle"></i> ${t('commandes.anciennes_actives', { n: anciennes })}
    <button class="btn btn-primary btn-sm" onclick="voirToutesCommandesActives()">${t('commandes.voir_anciennes')}</button>`;
  el.style.display = 'flex';
}

window.voirToutesCommandesActives = () => { state.cmdToutesActives = true; loadCommandes(); };
window.voirCommandesDuJour = () => { state.cmdToutesActives = false; loadCommandes(); };

async function loadCommandes() {
  const dateEl = document.getElementById('filter-cmd-date');
  // Par défaut la vue se réinitialise chaque jour sur "aujourd'hui" au lieu
  // d'accumuler tout l'historique — comme Facturation et le dashboard.
  if (dateEl && !dateEl.value) dateEl.value = today();

  const statut = document.getElementById('filter-cmd-statut')?.value || '';
  const date   = dateEl?.value || '';
  // Vue « toutes les commandes en cours, tous jours confondus » (bandeau ci-dessous).
  const toutesActives = state.cmdToutesActives === true;
  let url = '/api/commandes?';
  if (toutesActives) url += 'actives=1';
  else {
    if (statut) url += `statut=${statut}&`;
    if (date)   url += `date=${date}`;
  }

  // Factures du même jour seulement (une facture porte la date de sa commande) : sans
  // période, le serveur relisait les 300 dernières factures à chaque rafraîchissement.
  const facturesUrl = date && !toutesActives ? `/api/factures?debut=${date}&fin=${date}` : '/api/factures';
  oublierCommandesFantomes();
  const [commandesRes, factures] = await Promise.all([api(url), api(facturesUrl)]);
  void afficherBandeauCommandesAnciennes(commandesRes || [], date, toutesActives);
  // Commandes créées hors-ligne, pas encore synchronisées : affichées tout de
  // suite (respecte le filtre statut si un filtre précis est actif).
  const pending = getPendingCommandes().filter(c => !statut || c.statut === statut);
  if (!commandesRes && pending.length === 0) return;
  const commandes = [...pending, ...(commandesRes || [])];
  state.commandes = commandes;
  if (factures) state.factures = factures;

  const tbody = document.getElementById('commandes-tbody');
  if (commandes.length === 0) {
    tbody.innerHTML = `<tr><td colspan="7" class="empty-state" style="padding:32px"><i class="fas fa-list-alt"></i><p>${t('commandes.aucune')}</p></td></tr>`;
    return;
  }

  tbody.innerHTML = commandes.map(c => {
    const items = (c.items || []).map(i => `${i.quantite}x ${escapeHtml(i.nom)}`).join(', ');
    if (c._pending) {
      return `
      <tr class="commande-pending">
        <td data-label="${t('common.num')}"><strong>${c.numero}</strong></td>
        <td data-label="${t('common.date')}" style="font-size:.78rem;color:var(--gray)">${fmtDate(c.createdAt)}</td>
        <td data-label="${t('commandes.th_articles')}" style="font-size:.82rem">${items}</td>
        <td data-label="${t('commandes.th_total')}"><strong>${fmt(c.total)}</strong></td>
        <td data-label="${t('commandes.th_table')}" style="color:var(--gray);font-size:.82rem">—</td>
        <td data-label="${t('common.status')}"><span class="badge-pending-sync"><i class="fas fa-cloud-upload-alt"></i> ${t('commandes.hors_ligne_sync')}</span></td>
        <td data-label="${t('common.actions')}">
          <button class="btn btn-secondary btn-sm" onclick="retirerCommandeHorsLigne('${c._queueId}')" title="${t('commandes.retirer_hors_ligne_titre')}">
            <i class="fas fa-trash"></i> ${t('commandes.retirer_hors_ligne')}
          </button>
        </td>
      </tr>`;
    }
    const alreadyFactured = state.factures.some(f => f.commandeId === c.id);
    const role = state.user?.role;
    const canEnvoyer = c.statut === 'en-attente' && (role === 'admin' || role === 'serveur');
    const canFacture = !alreadyFactured && c.statut === 'en-preparation' && role !== 'serveur';
    const canCancel  = role === 'admin' && !['annulee', 'servie'].includes(c.statut);
    const canEdit    = !alreadyFactured && !['annulee', 'servie'].includes(c.statut)
      && !(c.statut === 'en-preparation' && role === 'serveur');
    const nomClientCmd = c.commandeClient ? `${escapeHtml(c.clientPrenom || '')} ${escapeHtml(c.clientNom || '')}`.trim() : '';
    return `
    <tr>
      <td data-label="${t('common.num')}"><strong>${c.numero}</strong> ${badgeQui(c)} ${badgeMode(c)} ${badgeSupplement(c)}${nomClientCmd ? `<div style="font-size:.78rem;color:var(--gray);margin-top:2px">${nomClientCmd}</div>` : ''}</td>
      <td data-label="${t('common.date')}" style="font-size:.78rem;color:var(--gray)">${fmtDate(c.createdAt)}</td>
      <td data-label="${t('commandes.th_articles')}" style="font-size:.82rem">${items}${c.clientNote ? `<div style="font-size:.74rem;color:var(--gray);font-style:italic;margin-top:2px"><i class="fas fa-comment"></i> ${escapeHtml(c.clientNote)}</div>` : ''}</td>
      <td data-label="${t('commandes.th_total')}"><strong>${fmt(c.total)}</strong></td>
      <td data-label="${t('commandes.th_table')}" style="color:var(--gray);font-size:.82rem">${c.commandeClient
        ? `${c.clientTelephone ? `<a href="tel:${escapeHtml(c.clientTelephone)}" style="color:var(--primary);text-decoration:none;white-space:nowrap"><i class="fas fa-phone"></i> ${escapeHtml(c.clientTelephone)}</a>` : '—'}${c.clientLocalisation ? `<br><a href="${escapeHtml(localisationHref(c.clientLocalisation))}" target="_blank" rel="noopener" style="color:var(--primary);font-weight:600;text-decoration:none;white-space:nowrap"><i class="fas fa-location-dot"></i> ${t('commandes.localisation')}</a>` : ''}${c.clientRepere ? `<div style="font-size:.74rem;margin-top:2px"><i class="fas fa-map-signs"></i> ${escapeHtml(c.clientRepere)}</div>` : ''}`
        : (escapeHtml(c.tableNumero) || '—')}</td>
      <td data-label="${t('common.status')}">${badgeStatus(c.statut)}</td>
      <td data-label="${t('common.actions')}">
        <button class="btn btn-secondary btn-sm" onclick="viewCommande('${c.id}')">
          <i class="fas fa-eye"></i>
        </button>
        ${canEdit ? `<button class="btn btn-secondary btn-sm" onclick="openEditCommande('${c.id}')" title="${t('commandes.modifier_titre')}">
          <i class="fas fa-edit"></i>
        </button>` : ''}
        ${canEnvoyer ? `<button class="btn btn-primary btn-sm" onclick="envoyerFacturation('${c.id}','${c.numero}')" title="${t('commandes.envoyer_titre')}">
          <i class="fas fa-paper-plane"></i> ${t('commandes.envoyer_btn')}
        </button>` : ''}
        ${canFacture ? `<button class="btn btn-accent btn-sm" onclick="openNewFactureForCmd('${c.id}')">
          <i class="fas fa-receipt"></i> ${t('commandes.facturer_btn')}
        </button>` : ''}
        ${canCancel ? `<button class="btn btn-danger btn-sm" onclick="annulerCommande('${c.id}','${c.numero}')">
          <i class="fas fa-times"></i>
        </button>` : ''}
      </td>
    </tr>`;
  }).join('');
}

async function viewCommande(id) {
  const c = state.commandes.find(x => x.id === id);
  if (!c) return;

  const items = (c.items || []).map(i => `
    <div class="commande-item">
      <span><span class="commande-item-qty">${i.quantite}</span> ${escapeHtml(i.nom)}</span>
      <span>${fmt(i.sousTotal)}</span>
    </div>`).join('');

  document.getElementById('modal-detail-titre').textContent = t('commandes.detail_titre', { numero: c.numero });
  document.getElementById('modal-detail-body').innerHTML = `
    <div style="margin-bottom:12px">
      ${badgeQui(c) || badgeMode(c) || badgeSupplement(c) ? `<p style="margin-bottom:8px">${badgeQui(c)} ${badgeMode(c)} ${badgeSupplement(c)}</p>` : ''}
      ${c.commandeClient ? `
        <div style="background:var(--light);border-radius:8px;padding:10px 12px;margin-bottom:10px">
          <p style="font-weight:700">${escapeHtml(c.clientPrenom || '')} ${escapeHtml(c.clientNom || '')}</p>
          ${c.clientTelephone ? `<p style="font-size:.85rem;margin-top:3px"><i class="fas fa-phone"></i> <a href="tel:${escapeHtml(c.clientTelephone)}" style="color:var(--primary);text-decoration:none">${escapeHtml(c.clientTelephone)}</a></p>` : ''}
          ${c.clientLocalisation ? `<p style="font-size:.85rem;margin-top:3px"><a href="${escapeHtml(localisationHref(c.clientLocalisation))}" target="_blank" rel="noopener" style="color:var(--primary);font-weight:700;text-decoration:none"><i class="fas fa-location-dot"></i> ${t('commandes.voir_localisation')}</a></p>` : ''}
          ${c.clientRepere ? `<p style="font-size:.85rem;margin-top:3px"><i class="fas fa-map-signs"></i> ${escapeHtml(c.clientRepere)}</p>` : ''}
          ${c.clientNote ? `<p style="font-size:.85rem;margin-top:3px;font-style:italic"><i class="fas fa-comment"></i> ${escapeHtml(c.clientNote)}</p>` : ''}
        </div>` : ''}
      ${c.tableNumero ? `<p><strong>${t('commandes.table_label')}</strong> ${escapeHtml(c.tableNumero)}</p>` : ''}
      ${c.note ? `<p style="color:var(--gray);font-size:.85rem;font-style:italic"><i class="fas fa-sticky-note"></i> ${escapeHtml(c.note)}</p>` : ''}
      <p><strong>${t('commandes.statut_label')}</strong> ${badgeStatus(c.statut)}</p>
      <p style="font-size:.8rem;color:var(--gray)"><strong>${t('commandes.creee_par_label')}</strong> ${escapeHtml(c.commandeClient ? (c.clientNom || t('commandes.client_en_ligne')) : (c.createdByNom || c.createdBy))} – ${fmtDate(c.createdAt)}</p>
      ${modeCorrectionHtml(c)}
      ${supplementCorrectionHtml(c)}
    </div>
    <div style="margin-bottom:12px">${items}</div>
    <div style="text-align:right;font-size:1.1rem;font-weight:800;color:var(--primary)">
      ${t('commandes.total_label', { total: fmt(c.total) })}
    </div>`;
  openModal('detail-commande');
  if (document.getElementById('detail-parent')) {
    const candidats = await chargerParentCandidats(c.date || today(), c.id);
    const select = document.getElementById('detail-parent');
    if (select) select.innerHTML = optionsParent(candidats, c.commandeParentId || '');
  }
}

// Supplément après coup : marquer / démarquer, rattacher à la commande d'origine (mêmes
// rôles que la correction du mode). Une commande qui a déjà des suppléments rattachés ne
// peut pas en devenir un — le serveur le refuse.
function supplementCorrectionHtml(c) {
  const peut = ['admin', 'caissiere', 'caissier-en-ligne'].includes(state.user?.role)
    && c.statut !== 'annulee' && !c._pending && !c.commandeClient;
  if (!peut) return '';
  if (c.supplement !== true) {
    return `<p style="margin-top:6px"><button class="btn btn-secondary btn-sm" onclick="enregistrerSupplement('${c.id}', true, false)">
      <i class="fas fa-plus-circle"></i> ${t('supplement.marquer')}</button></p>`;
  }
  return `<div style="margin-top:8px;padding:8px 10px;background:var(--light);border-radius:8px">
    <label for="detail-parent" style="font-size:.82rem;font-weight:600">${t('supplement.rattacher_a')}</label>
    <select id="detail-parent" style="width:100%;margin:4px 0 6px"><option>…</option></select>
    <button class="btn btn-primary btn-sm" onclick="enregistrerSupplement('${c.id}', true, true)"><i class="fas fa-link"></i> ${t('supplement.rattacher')}</button>
    <button class="btn btn-secondary btn-sm" onclick="enregistrerSupplement('${c.id}', false, false)">${t('supplement.demarquer')}</button>
  </div>`;
}

window.enregistrerSupplement = async (id, supplement, avecParent) => {
  const body = { supplement };
  if (avecParent) body.commandeParentId = document.getElementById('detail-parent')?.value || null;
  showLoader();
  const res = await api(`/api/commandes/${id}/supplement`, { method: 'PUT', body: JSON.stringify(body) });
  hideLoader();
  if (!res?.id) { toast(res?.error || t('common.error'), 'error'); return; }
  toast(t('supplement.enregistre'), 'success');
  const c = state.commandes.find(x => x.id === id);
  if (c) Object.assign(c, res);
  viewCommande(id);
  if (state.currentPage === 'commandes-en-ligne') loadCommandesLigne(); else if (state.currentPage === 'commandes') loadCommandes();
};

// Correction du mode après coup (même facturée/servie) : admin et caisse uniquement, comme
// côté serveur (ROLES_MODE dans utils/commandeUpdate.js).
function modeCorrectionHtml(c) {
  const peut = ['admin', 'caissiere', 'caissier-en-ligne'].includes(state.user?.role)
    && c.statut !== 'annulee' && !c._pending;
  if (!peut) return '';
  const autre = c.modeConsommation === 'sur-place' ? 'a-emporter' : 'sur-place';
  const libelle = t(autre === 'sur-place' ? 'mode.sur_place' : 'mode.a_emporter');
  return `<p style="margin-top:8px"><button class="btn btn-secondary btn-sm" onclick="changerModeCommande('${c.id}','${autre}')">
    <i class="fas fa-exchange-alt"></i> ${t('mode.changer_vers', { mode: libelle })}</button></p>`;
}

window.changerModeCommande = async (id, mode) => {
  showLoader();
  const res = await api(`/api/commandes/${id}`, { method: 'PUT', body: JSON.stringify({ modeConsommation: mode }) });
  hideLoader();
  if (!res?.id) { toast(res?.error || t('common.error'), 'error'); return; }
  toast(t('mode.corrige'), 'success');
  const c = state.commandes.find(x => x.id === id);
  if (c) Object.assign(c, { modeConsommation: mode, modeSource: 'manuel', modeEstime: false });
  viewCommande(id);
  if (state.currentPage === 'commandes-en-ligne') loadCommandesLigne(); else if (state.currentPage === 'commandes') loadCommandes();
};

async function annulerCommande(id, numero) {
  if (!(await confirmDialog(t('commandes.cancel_confirm', { numero }), { danger: true }))) return;
  const res = await api(`/api/commandes/${id}`, { method: 'DELETE' });
  if (res?.message) {
    toast(res.factureSupprimee ? t('commandes.annulee_facture_del') : t('commandes.annulee'), 'warning');
    if (state.currentPage === 'commandes-en-ligne') loadCommandesLigne(); else loadCommandes();
  }
}

window.envoyerFacturation = async (id, numero) => {
  if (!(await confirmDialog(t('commandes.send_confirm', { numero })))) return;
  showLoader();
  const res = await api(`/api/commandes/${id}/envoyer`, { method: 'PUT', body: '{}' });
  hideLoader();
  if (!res?.id) { toast(res?.error || t('common.error'), 'error'); return; }
  toast(t('commandes.envoyee', { numero }), 'success');
  loadCommandes();
};

// ─── Modification libre d'une commande (serveur, avant facturation) ───

window.openEditCommande = async (id) => {
  const c = state.commandes.find(x => x.id === id);
  if (!c) return;

  document.getElementById('editcmd-id').value = id;
  document.getElementById('editcmd-numero').textContent = c.numero;
  state.editCommandeItems = (c.items || []).map(i => ({ ...i }));
  // Commande d'avant le 2026-11-01 sans rôle connu : son mode ne suit pas les articles
  // (même règle que le serveur, PUT /:id/items), seul un choix explicite le change.
  state.editMode = {
    mode: c.modeConsommation || modeParDefautClient(c.createdByRole, c.items),
    manuel: c.modeSource === 'manuel' || !c.createdByRole,
    touche: false,
    role: c.createdByRole || null,
  };

  if (state.menu.length === 0) {
    const menu = await api('/api/menu');
    if (menu) state.menu = menu;
  }
  editcmdPicker.reset();

  renderEditCommandeItems();
  openModal('edit-commande');
};

function renderEditCommandeItems() {
  const container = document.getElementById('editcmd-items');
  if (state.editCommandeItems.length === 0) {
    container.innerHTML = `<p style="color:var(--gray);font-size:.85rem;text-align:center;padding:12px">${t('commandes.aucun_article')}</p>`;
  } else {
    container.innerHTML = state.editCommandeItems.map((item, i) => `
      <div class="panier-item">
        <input class="panier-qty" type="number" min="1" max="99" value="${item.quantite}"
          onchange="updateEditCommandeQty(${i}, this.value)">
        <span class="panier-item-nom">${escapeHtml(item.nom)}</span>
        <span class="panier-item-prix">${fmt(item.sousTotal)}</span>
        <button class="panier-item-remove" onclick="removeEditCommandeItem(${i})">
          <i class="fas fa-trash"></i>
        </button>
      </div>`).join('');
  }
  const total = state.editCommandeItems.reduce((s, i) => s + i.sousTotal, 0);
  document.getElementById('editcmd-total').textContent = t('commandes.total_label', { total: fmt(total) });

  if (!state.editMode.manuel) state.editMode.mode = modeParDefautClient(state.editMode.role, state.editCommandeItems);
  renderModeToggle('editcmd-mode-toggle', 'editcmd-mode-hint', state.editMode, state.editMode.role);
}

window.updateEditCommandeQty = (i, qty) => {
  const q = Math.max(1, parseInt(qty, 10) || 1);
  state.editCommandeItems[i].quantite = q;
  state.editCommandeItems[i].sousTotal = state.editCommandeItems[i].prix * q;
  renderEditCommandeItems();
};

window.removeEditCommandeItem = (i) => {
  state.editCommandeItems.splice(i, 1);
  renderEditCommandeItems();
};

function addToEditCommande(id, nom, prix, categorie) {
  const existing = state.editCommandeItems.find(p => p.menuItemId === id);
  if (existing) { existing.quantite++; existing.sousTotal = existing.prix * existing.quantite; }
  else { state.editCommandeItems.push({ menuItemId: id, nom, prix, categorie: categorie || '', quantite: 1, sousTotal: prix }); }
  renderEditCommandeItems();
}

async function saveEditCommande() {
  if (state.editCommandeItems.length === 0) { toast(t('commandes.min_1_article'), 'warning'); return; }
  const id = document.getElementById('editcmd-id').value;

  showLoader();
  const body = { items: state.editCommandeItems };
  if (state.editMode.touche) body.modeConsommation = state.editMode.mode;
  const res = await api(`/api/commandes/${id}/items`, {
    method: 'PUT',
    body: JSON.stringify(body),
  });
  hideLoader();

  if (!res?.id) { toast(res?.error || t('commandes.modif_erreur'), 'error'); return; }
  toast(t('commandes.modifiee'), 'success');
  closeModal('edit-commande');
  if (state.currentPage === 'commandes-en-ligne') loadCommandesLigne(); else loadCommandes();
}

window.viewCommande = viewCommande;
window.annulerCommande = annulerCommande;

// ─── NOUVELLE COMMANDE (panier) ────────────────────────

async function openNewCommande(source = 'sur-place') {
  if (state.menu.length === 0) {
    const menu = await api('/api/menu');
    if (menu) state.menu = menu;
  }
  state.panier = [];
  state.panierSource = source;
  state.panierMode = { mode: modeParDefautClient(state.user?.role, []), manuel: false };
  state.panierSupplement = { coche: false, manuel: false, parentId: '' };
  state.parentCandidats = [];
  renderPanier();
  panierPicker.reset();
  document.getElementById('modal-commande-title').textContent =
    source === 'en-ligne' ? t('cmdligne.new') : t('commandes.new');

  // Antidatage réservé à admin/caissière (voir resolveCommandeDate côté serveur) : permet
  // de rattraper aujourd'hui une commande réellement passée un jour précédent (oubliée),
  // pour qu'elle compte dans le bilan du bon jour plutôt que celui de la saisie.
  const peutAntidater = ['admin', 'caissiere'].includes(state.user?.role);
  const dateGroup = document.getElementById('cmd-date-group');
  const dateInput = document.getElementById('cmd-date-input');
  dateGroup.style.display = peutAntidater ? '' : 'none';
  const today = new Date().toISOString().split('T')[0];
  const minDate = new Date(Date.now() - 30 * 86_400_000).toISOString().split('T')[0];
  dateInput.max = today;
  dateInput.min = minDate;
  dateInput.value = today;

  openModal('commande');
  rechargerParentCandidats();
}

function addToPanier(id, nom, prix, categorie) {
  const existing = state.panier.find(p => p.menuItemId === id);
  if (existing) { existing.quantite++; existing.sousTotal = existing.prix * existing.quantite; }
  else { state.panier.push({ menuItemId: id, nom, prix, categorie: categorie || '', quantite: 1, sousTotal: prix }); }
  renderPanier();
}

// Construit la liste de résultats dans un dropdown de recherche donné.
// onSelect(id, nom, prix, categorie) est appelé au clic sur un article.
function renderMenuSearchDropdown(query, dropdown, onSelect) {
  const menuDispo = state.menu.filter(m => m.disponible);
  const q = query.toLowerCase();
  const filtered  = q ? menuDispo.filter(m => m.nom.toLowerCase().includes(q)) : menuDispo;

  if (!filtered.length) {
    dropdown.innerHTML = `<div class="menu-search-empty"><i class="fas fa-search"></i> ${t('menu.aucun_resultat_court')}</div>`;
    dropdown.style.display = 'block';
    return;
  }

  const cats = [...new Set(filtered.map(m => m.categorie).filter(Boolean))].sort();
  let html = '';
  cats.forEach(cat => {
    const items = filtered.filter(m => m.categorie === cat);
    if (!items.length) return;
    html += `<div class="menu-search-cat">${cat}</div>`;
    items.forEach(m => {
      html += `<div class="menu-search-item" data-id="${m.id}" data-nom="${m.nom}" data-prix="${m.prix}" data-cat="${m.categorie || ''}">
        <span class="menu-search-item-nom">${hlSearch(m.nom, q)}</span>
        <span class="menu-search-item-prix">${fmt(m.prix)}</span>
      </div>`;
    });
  });
  filtered.filter(m => !m.categorie).forEach(m => {
    html += `<div class="menu-search-item" data-id="${m.id}" data-nom="${m.nom}" data-prix="${m.prix}" data-cat="">
      <span class="menu-search-item-nom">${hlSearch(m.nom, q)}</span>
      <span class="menu-search-item-prix">${fmt(m.prix)}</span>
    </div>`;
  });

  dropdown.innerHTML = html;
  dropdown.style.display = 'block';

  dropdown.querySelectorAll('.menu-search-item').forEach(el => {
    el.addEventListener('click', () => {
      onSelect(el.dataset.id, el.dataset.nom, Number(el.dataset.prix), el.dataset.cat);
    });
  });
}

// Câble un champ "rechercher un article" réutilisable (panier, modification
// commande, modification facture) : saisie libre + résultats en dropdown,
// au lieu d'un <select> qu'il faut parcourir sans pouvoir taper.
// `ouvrirAuFocus: false` (fenêtres de modification commande/facture) : la liste ne s'ouvre
// qu'une fois au moins 2 lettres tapées. Ouverte d'office sur tout le menu, elle recouvrait
// les lignes déjà présentes et un appui destiné au prix d'une ligne ajoutait l'article
// caché dessous (FACT-1224 du 2026-11-18 : un vin remplacé par une sauce).
function setupMenuSearchPicker(wrapperId, inputId, clearId, dropdownId, onSelect, { ouvrirAuFocus = true } = {}) {
  const input    = document.getElementById(inputId);
  const clearBtn = document.getElementById(clearId);
  const dropdown = document.getElementById(dropdownId);

  function handleSelect(id, nom, prix, cat) {
    onSelect(id, nom, prix, cat);
    input.value = '';
    clearBtn.style.display = 'none';
    dropdown.style.display = 'none';
  }

  function doRender(query) {
    if (!ouvrirAuFocus && query.length < 2) { dropdown.style.display = 'none'; return; }
    renderMenuSearchDropdown(query, dropdown, handleSelect);
  }

  input.addEventListener('input', () => {
    const q = input.value.trim();
    clearBtn.style.display = q ? 'block' : 'none';
    doRender(q);
  });
  input.addEventListener('focus', () => {
    if (state.menu.length) doRender(input.value.trim());
  });
  clearBtn.addEventListener('click', () => {
    input.value = '';
    clearBtn.style.display = 'none';
    dropdown.style.display = 'none';
    input.focus();
  });
  document.addEventListener('click', e => {
    if (!e.target.closest(`#${wrapperId}`)) dropdown.style.display = 'none';
  });

  return {
    reset() { input.value = ''; clearBtn.style.display = 'none'; dropdown.style.display = 'none'; },
  };
}

function hlSearch(text, query) {
  if (!query) return text;
  return text.replace(
    new RegExp(`(${query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')})`, 'gi'),
    '<mark class="search-hl">$1</mark>'
  );
}

function renderPanier() {
  const container = document.getElementById('panier-items');
  const totalEl   = document.getElementById('panier-total');
  const totalVal  = document.getElementById('panier-total-val');

  if (!state.panierMode.manuel) state.panierMode.mode = modeParDefautClient(state.user?.role, state.panier);
  renderModeToggle('cmd-mode-toggle', 'cmd-mode-hint', state.panierMode, state.user?.role);
  renderPanierSupplement();

  if (state.panier.length === 0) {
    container.innerHTML = `<p style="color:var(--gray);font-size:.85rem;text-align:center;padding:12px">${t('commandes.aucun_article')}</p>`;
    totalEl.style.display = 'none';
    return;
  }

  container.innerHTML = state.panier.map((item, i) => `
    <div class="panier-item">
      <input class="panier-qty" type="number" min="1" max="99" value="${item.quantite}"
        onchange="updatePanierQty(${i}, this.value)">
      <span class="panier-item-nom">${item.nom}</span>
      <span class="panier-item-prix">${fmt(item.sousTotal)}</span>
      <button class="panier-item-remove" onclick="removePanierItem(${i})">
        <i class="fas fa-trash"></i>
      </button>
    </div>`).join('');

  const total = state.panier.reduce((s, p) => s + p.sousTotal, 0);
  totalEl.style.display = 'flex';
  totalVal.textContent  = `${fmt(total)}`;
}

window.updatePanierQty = (i, val) => {
  const qty = Math.max(1, parseInt(val) || 1);
  state.panier[i].quantite = qty;
  state.panier[i].sousTotal = state.panier[i].prix * qty;
  renderPanier();
};

window.removePanierItem = (i) => {
  state.panier.splice(i, 1);
  renderPanier();
};

async function saveCommande() {
  if (state.panier.length === 0) { toast(t('commandes.ajoutez_article'), 'warning'); return; }
  const isOnline = state.panierSource === 'en-ligne';
  const body = {
    items: state.panier,
    source: state.panierSource || 'sur-place',
    modeConsommation: state.panierMode.mode,
    supplement: state.panierSupplement.coche,
  };
  if (state.panierSupplement.coche && state.panierSupplement.parentId) {
    body.commandeParentId = state.panierSupplement.parentId;
  }
  const dateGroup = document.getElementById('cmd-date-group');
  const dateValue = document.getElementById('cmd-date-input')?.value;
  if (dateGroup && dateGroup.style.display !== 'none' && dateValue) body.date = dateValue;
  showLoader();
  const res = await api('/api/commandes', { method: 'POST', body: JSON.stringify(body) });
  hideLoader();
  if (res?.id) {
    toast(t('commandes.creee', { numero: res.numero }), 'success');
    closeModal('commande');
    if (isOnline) loadCommandesLigne(); else loadCommandes();
  } else if (res?.queued) {
    // Pas de réseau : affichée tout de suite avec un badge "en attente de synchro"
    // (voir loadCommandes/loadCommandesLigne), elle partira au retour de connexion.
    addPendingCommande({
      id: `local_${res.queueId}`,
      _queueId: res.queueId,
      _pending: true,
      numero: t('commandes.en_attente_numero'),
      items: state.panier,
      total: state.panier.reduce((s, p) => s + p.sousTotal, 0),
      statut: state.user?.role === 'serveur' ? 'en-attente' : 'en-preparation',
      source: state.panierSource || 'sur-place',
      modeConsommation: state.panierMode.mode,
      createdAt: new Date().toISOString(),
      createdBy: state.user?.nom || '',
    });
    closeModal('commande');
    if (isOnline) loadCommandesLigne(); else loadCommandes();
  } else {
    toast(res?.error || t('commandes.creation_erreur'), 'error');
  }
}

// ─── COMMANDES EN LIGNE (caissière) ────────────────────

async function loadCommandesLigne() {
  const startEl = document.getElementById('filter-cmdligne-start');
  const endEl   = document.getElementById('filter-cmdligne-end');

  // Par défaut la vue se réinitialise chaque jour sur "aujourd'hui" (comme Facturation) —
  // la caissière peut élargir la période, ça filtre aussitôt (voir écouteurs 'change').
  if (startEl && !startEl.value) startEl.value = today();
  if (endEl   && !endEl.value)   endEl.value   = today();

  const debut = startEl?.value || '';
  const fin   = endEl?.value   || '';

  let url = '/api/commandes?source=en-ligne';
  if (debut) url += `&debut=${debut}`;
  if (fin)   url += `&fin=${fin}`;

  const facturesUrl = debut && fin ? `/api/factures?debut=${debut}&fin=${fin}` : '/api/factures';
  const [commandesRes, factures] = await Promise.all([api(url), api(facturesUrl)]);
  const pendingEnLigne = getPendingCommandes().filter(c => c.source === 'en-ligne');
  if (!commandesRes && pendingEnLigne.length === 0) return;
  const commandes = [...pendingEnLigne, ...(commandesRes || [])];
  state.commandes = commandes; // openEditCommande() lit depuis state.commandes
  if (factures) state.factures = factures;

  // Reste affichée même une fois facturée/payée (statut 'servie') ou annulée — le serveur a
  // déjà filtré sur source=en-ligne et sur la période choisie, donc tout ce qui revient ici
  // est pertinent : c'est un historique journalier, pas juste une file d'attente.
  const enLigne = commandes;
  const tbody = document.getElementById('commandes-ligne-tbody');
  if (enLigne.length === 0) {
    tbody.innerHTML = `<tr><td colspan="7" class="empty-state" style="padding:32px"><i class="fas fa-globe"></i><p>${t('commandes.aucune_ligne')}</p></td></tr>`;
    return;
  }

  tbody.innerHTML = enLigne.map(c => {
    const items = (c.items || []).map(i => `${i.quantite}x ${escapeHtml(i.nom)}`).join(', ');
    if (c._pending) {
      return `
      <tr class="commande-pending">
        <td data-label="${t('common.num')}"><strong>${c.numero}</strong></td>
        <td data-label="${t('common.date')}" style="font-size:.78rem;color:var(--gray)">${fmtDate(c.createdAt)}</td>
        <td data-label="${t('commandes.dl_client')}">—</td>
        <td data-label="${t('commandes.th_articles')}" style="font-size:.82rem">${items}</td>
        <td data-label="${t('commandes.th_total')}"><strong>${fmt(c.total)}</strong></td>
        <td data-label="${t('common.status')}"><span class="badge-pending-sync"><i class="fas fa-cloud-upload-alt"></i> ${t('commandes.hors_ligne_sync')}</span></td>
        <td data-label="${t('common.actions')}">
          <button class="btn btn-secondary btn-sm" onclick="retirerCommandeHorsLigne('${c._queueId}')" title="${t('commandes.retirer_hors_ligne_titre')}">
            <i class="fas fa-trash"></i> ${t('commandes.retirer_hors_ligne')}
          </button>
        </td>
      </tr>`;
    }
    const alreadyFactured = state.factures.some(f => f.commandeId === c.id);
    const canEdit    = !alreadyFactured && !['annulee', 'servie'].includes(c.statut);
    const canFacture = !alreadyFactured && c.statut === 'en-preparation';
    // Annuler une commande en ligne : rien ne le permettait sur cette page, et elle restait
    // « en cours » pour toujours une fois le jour passé (CMD-1304, 1317, 1318, novembre 2026).
    const canCancel  = state.user?.role === 'admin' && !['annulee', 'servie'].includes(c.statut);
    const nomClient = c.commandeClient ? `${escapeHtml(c.clientPrenom || '')} ${escapeHtml(c.clientNom || '')}`.trim() : '';
    return `
    <tr>
      <td data-label="${t('common.num')}"><strong>${c.numero}</strong></td>
      <td data-label="${t('common.date')}" style="font-size:.78rem;color:var(--gray)">${fmtDate(c.createdAt)}</td>
      <td data-label="${t('commandes.dl_client')}">${badgeQui(c)} ${badgeMode(c)} ${badgeSupplement(c)}${nomClient ?`<div style="font-size:.78rem;margin-top:3px">${nomClient}</div>` : ''}${c.clientTelephone ? `<div style="margin-top:2px"><a href="tel:${escapeHtml(c.clientTelephone)}" style="color:var(--primary);font-size:.76rem;text-decoration:none;white-space:nowrap"><i class="fas fa-phone"></i> ${escapeHtml(c.clientTelephone)}</a></div>` : ''}${c.clientRepere ? `<div style="font-size:.74rem;color:var(--gray);margin-top:2px"><i class="fas fa-map-signs"></i> ${escapeHtml(c.clientRepere)}</div>` : ''}</td>
      <td data-label="${t('commandes.th_articles')}" style="font-size:.82rem">${items}${c.clientNote ? `<div style="font-size:.74rem;color:var(--gray);font-style:italic;margin-top:2px"><i class="fas fa-comment"></i> ${escapeHtml(c.clientNote)}</div>` : ''}</td>
      <td data-label="${t('commandes.th_total')}"><strong>${fmt(c.total)}</strong></td>
      <td data-label="${t('common.status')}">${badgeStatus(c.statut)}</td>
      <td data-label="${t('common.actions')}">
        ${c.clientLocalisation ? `<a class="btn btn-secondary btn-sm" href="${escapeHtml(localisationHref(c.clientLocalisation))}" target="_blank" rel="noopener" title="${t('commandes.voir_localisation')}">
          <i class="fas fa-location-dot"></i>
        </a>` : ''}
        <button class="btn btn-secondary btn-sm" onclick="viewCommande('${c.id}')" title="${t('commandes.voir_detail')}">
          <i class="fas fa-eye"></i>
        </button>
        ${canEdit ? `<button class="btn btn-secondary btn-sm" onclick="openEditCommande('${c.id}')" title="${t('common.modifier')}">
          <i class="fas fa-edit"></i>
        </button>` : ''}
        ${canFacture ? `<button class="btn btn-accent btn-sm" onclick="openNewFactureForCmd('${c.id}')">
          <i class="fas fa-receipt"></i> ${t('commandes.facturer_btn')}
        </button>` : ''}
        ${canCancel ? `<button class="btn btn-danger btn-sm" onclick="annulerCommande('${c.id}','${c.numero}')" title="${t('commandes.annuler_titre')}">
          <i class="fas fa-times"></i>
        </button>` : ''}
      </td>
    </tr>`;
  }).join('');
}

// ─── FACTURATION ───────────────────────────────────────

async function loadFactures() {
  const startEl = document.getElementById('filter-fact-start');
  const endEl   = document.getElementById('filter-fact-end');

  // Par défaut la vue se réinitialise chaque jour sur "aujourd'hui" au lieu
  // d'accumuler tout l'historique — comme le dashboard. La caissière peut
  // choisir une autre période, ça filtre aussitôt (voir écouteurs 'change').
  if (startEl && !startEl.value) startEl.value = today();
  if (endEl   && !endEl.value)   endEl.value   = today();

  const debut  = startEl?.value || '';
  const fin    = endEl?.value   || '';
  const statut = document.getElementById('filter-fact-statut')?.value || '';

  let url = '/api/factures?';
  if (debut)  url += `debut=${debut}&`;
  if (fin)    url += `fin=${fin}&`;
  if (statut) url += `statut=${statut}`;

  const factures = await api(url);
  if (!factures) return;
  // Tri par numéro de facture décroissant (les plus récentes d'abord) — parse le
  // suffixe numérique plutôt qu'un tri alphabétique sur la chaîne complète, pour
  // rester correct même si le nombre de factures dépasse un jour 4 chiffres.
  factures.sort((a, b) => {
    const na = parseInt((a.numero || '').slice(5), 10);
    const nb = parseInt((b.numero || '').slice(5), 10);
    return (isNaN(nb) ? 0 : nb) - (isNaN(na) ? 0 : na);
  });
  state.factures = factures;

  const tbody = document.getElementById('factures-tbody');
  renderResumeModesFactures(factures);

  if (factures.length === 0) {
    tbody.innerHTML = `<tr><td colspan="9" style="text-align:center;padding:32px;color:var(--gray)">Aucune facture</td></tr>`;
    return;
  }

  // Afficher le bouton de réparation s'il existe des numéros invalides
  const repairBtn = document.getElementById('btn-repair-numeros');
  if (repairBtn && state.user?.role === 'admin') {
    const hasBroken = factures.some(f => f.numero && f.numero.includes('NaN'));
    repairBtn.style.display = hasBroken ? 'inline-flex' : 'none';
  }

  const isAdmin = state.user?.role === 'admin';

  tbody.innerHTML = factures.map(f => {
    const nbArticles = (f.items || []).length;
    const canPay = f.statut === 'partielle';

    return `
    <tr>
      <td data-label="${t('common.num')}"><strong>${f.numero}</strong></td>
      <td data-label="${t('common.date')}" style="font-size:.8rem">${fmtDateOnly(f.date)}</td>
      <td data-label="${t('facturation.th_commande')}" style="font-size:.82rem;color:var(--gray)">${f.commandeNumero || '—'} ${f.modeConsommation === 'non-classe' ? '' : badgeMode(f)}${f.supplement ? ` ${badgeSupplement({ supplement: true })}` : ''}</td>
      <td data-label="${t('commandes.th_articles')}" style="font-size:.82rem">${nbArticles} article(s)</td>
      <td data-label="${t('commandes.th_total')}"><strong>${fmt(f.total)}</strong></td>
      <td data-label="${t('facturation.th_reste')}" style="color:${f.reste > 0 ? 'var(--danger)' : 'var(--success)'};font-weight:700">${fmt(f.reste)}</td>
      <td data-label="${t('facturation.dl_paiement')}" style="font-size:.82rem;color:var(--gray)">${f.modePaiement || '—'}</td>
      <td data-label="${t('common.status')}">${badgeStatus(f.statut)}</td>
      <td data-label="${t('common.actions')}">
        <button class="btn btn-secondary btn-sm" onclick="aperçuFacture('${f.id}')"><i class="fas fa-print"></i></button>
        ${canPay ? `<button class="btn btn-success btn-sm" onclick="openPayFacture('${f.id}','${fmt(f.reste)}')"><i class="fas fa-check"></i> Payer</button>` : ''}
        ${canPay ? `<button class="btn btn-secondary btn-sm" onclick="openEditFacture('${f.id}')" title="${t('facturation.modifier_title')}"><i class="fas fa-edit"></i></button>` : ''}
        ${isAdmin ? `<button class="btn btn-danger btn-sm" onclick="supprimerFacture('${f.id}','${f.numero}',${f.statut === 'payee'})" title="${t('facturation.supprimer_title')}"><i class="fas fa-trash"></i></button>` : ''}
      </td>
    </tr>`;
  }).join('');
}

// Résumé sur place / à emporter des factures affichées. Même règle que le rapport
// (server/utils/bilan.js, statsParMode) : une facture = une commande, sauf un supplément
// (compté à part) ; plats = tous les articles hors catégorie Boissons.
function renderResumeModesFactures(factures) {
  const el = document.getElementById('facturation-resume-modes');
  if (!el) return;
  if (!factures.length || !factures.some(f => f.modeConsommation)) { el.innerHTML = ''; return; }
  const vide = () => ({ commandes: 0, supplements: 0, plats: 0 });
  const r = { 'sur-place': vide(), 'a-emporter': vide(), 'non-classe': vide() };
  factures.forEach(f => {
    const m = r[f.modeConsommation] || r['non-classe'];
    if (f.supplement) m.supplements += 1; else m.commandes += 1;
    (f.items || []).forEach(i => { if (i.categorie !== 'Boissons') m.plats += i.quantite || 0; });
  });
  const bloc = (cle, icone, titre) => {
    const m = r[cle];
    const supp = m.supplements ? ` · ${t('facturation.resume_supplements', { n: m.supplements })}` : '';
    return `<span style="display:inline-flex;align-items:center;gap:6px;margin-right:18px"><i class="fas ${icone}"></i>
      <strong>${escapeHtml(titre)}</strong> : ${t('facturation.resume_commandes', { n: m.commandes })} · ${t('facturation.resume_plats', { n: m.plats })}${supp}</span>`;
  };
  el.innerHTML = bloc('sur-place', 'fa-utensils', t('mode.sur_place'))
    + bloc('a-emporter', 'fa-shopping-bag', t('mode.a_emporter'))
    + (r['non-classe'].commandes + r['non-classe'].supplements ? bloc('non-classe', 'fa-question-circle', t('mode.non_classe')) : '');
}

async function supprimerFacture(id, numero, estPayee) {
  const msg = estPayee
    ? t('facturation.deja_payee_supp', { numero })
    : t('facturation.supprimer_confirm', { numero });
  if (!(await confirmDialog(msg, { danger: true }))) return;

  const res = await api(`/api/factures/${id}`, { method: 'DELETE' });
  if (res?.message) {
    toast(t('facturation.supprimee'), 'warning');
    loadFactures();
  } else {
    toast(res?.error || t('common.error'), 'error');
  }
}
window.supprimerFacture = supprimerFacture;

async function repairNumeros() {
  if (!(await confirmDialog(t('facturation.reparer_confirm')))) return;
  showLoader();
  const res = await api('/api/factures/repair-numeros', { method: 'POST', body: '{}' });
  hideLoader();
  if (!res) { toast(t('facturation.reparation_erreur'), 'error'); return; }
  toast(res.message || t('facturation.reparation_ok'), 'success');
  document.getElementById('btn-repair-numeros').style.display = 'none';
  loadFactures();
}

// ─── Modification d'une facture (côté caissière) ───────
// La caissière (ou l'admin) modifie librement les articles et prix d'une
// facture non encore payée. Baisser un prix sous le tarif catalogue demande
// le code admin (voir findDiscountedItems / askDiscountPin).

window.openEditFacture = async (factureId) => {
  const f = state.factures.find(x => x.id === factureId);
  if (!f) return;
  document.getElementById('editfact-facture-id').value = factureId;
  document.getElementById('editfact-numero').textContent = f.numero;
  state.editFactureItems = (f.items || []).map(i => ({ ...i }));
  state.editFactureOrigine = (f.items || []).map(i => ({ ...i }));

  if (state.menu.length === 0) {
    const menu = await api('/api/menu');
    if (menu) state.menu = menu;
  }
  editfactPicker.reset();

  renderEditFactureItems();
  openModal('edit-facture');
};

function renderEditFactureItems() {
  const container = document.getElementById('editfact-items');
  if (state.editFactureItems.length === 0) {
    container.innerHTML = `<p style="color:var(--gray);font-size:.85rem;text-align:center;padding:12px">${t('commandes.aucun_article')}</p>`;
  } else {
    container.innerHTML = state.editFactureItems.map((item, i) => `
      <div class="panier-item">
        <input class="panier-qty" type="number" min="1" max="99" value="${item.quantite}"
          onchange="updateEditFactureQty(${i}, this.value)">
        <span class="panier-item-nom">${escapeHtml(item.nom)}</span>
        <input type="number" min="0" step="1" value="${item.prix}" style="width:80px" data-i="${i}" class="editfact-price-input">
        <span class="panier-item-prix" data-sous-i="${i}">${fmt(item.sousTotal)}</span>
        <button class="panier-item-remove" onclick="removeEditFactureItem(${i})">
          <i class="fas fa-trash"></i>
        </button>
      </div>`).join('');
  }

  // Délégation sur la liste entière : évite de recréer les <input> (donc de perdre le
  // focus/curseur) à chaque frappe — même raison que renderPayFacturePrices().
  container.oninput = function (e) {
    const inp = e.target.closest('.editfact-price-input');
    if (!inp) return;
    const i = Number(inp.dataset.i);
    const prix = Math.max(0, Number(inp.value) || 0);
    state.editFactureItems[i].prix = prix;
    state.editFactureItems[i].sousTotal = prix * state.editFactureItems[i].quantite;
    container.querySelector(`[data-sous-i="${i}"]`).textContent = `${fmt(state.editFactureItems[i].sousTotal)}`;
    updateEditFactureTotal();
  };

  updateEditFactureTotal();
}

function updateEditFactureTotal() {
  const total = state.editFactureItems.reduce((s, i) => s + i.sousTotal, 0);
  document.getElementById('editfact-total').textContent = `Total : ${fmt(total)}`;
}

window.updateEditFactureQty = (i, qty) => {
  const q = Math.max(1, parseInt(qty, 10) || 1);
  state.editFactureItems[i].quantite = q;
  state.editFactureItems[i].sousTotal = state.editFactureItems[i].prix * q;
  renderEditFactureItems();
};

window.removeEditFactureItem = (i) => {
  state.editFactureItems.splice(i, 1);
  renderEditFactureItems();
};

function addToEditFacture(id, nom, prix, categorie) {
  const existing = state.editFactureItems.find(p => p.menuItemId === id);
  if (existing) { existing.quantite++; existing.sousTotal = existing.prix * existing.quantite; }
  else { state.editFactureItems.push({ menuItemId: id, nom, prix, categorie: categorie || '', quantite: 1, sousTotal: prix }); }
  renderEditFactureItems();
}

// Repère les articles dont le prix saisi est en dessous du tarif catalogue
// (menu) — ceux-là nécessitent le code admin (voir carte "Code de baisse de
// prix" dans Utilisateurs).
function findDiscountedItems(items) {
  return items.filter(i => {
    if (!i.menuItemId) return false;
    const menuItem = state.menu.find(m => m.id === i.menuItemId);
    return menuItem && Number(i.prix) < Number(menuItem.prix);
  });
}

// Retourne le code à envoyer au serveur, ou null si la caissière annule —
// dans ce cas l'appelant doit abandonner l'enregistrement. Si un code déjà
// saisi est encore dans sa fenêtre de validité (state.discountOtp), il est
// réutilisé silencieusement sans nouvelle saisie.
async function askDiscountPin(discountedItems) {
  if (state.discountOtp && new Date(state.discountOtp.expiresAt).getTime() > Date.now()) {
    return state.discountOtp.code;
  }
  const noms = discountedItems.map(i => i.nom).join(', ');
  return promptDialog(t('facturation.discount_pin_prompt', { noms }), {
    title: t('facturation.discount_pin_title'),
    placeholder: t('facturation.discount_pin_placeholder'),
    inputType: 'password',
  });
}

// Mémorise (ou efface) la fenêtre de validité du code après une réponse serveur —
// à appeler après tout appel API ayant pu envoyer un discountPin.
function trackDiscountOtp(code, res) {
  if (res?.discountValidUntil) {
    state.discountOtp = { code, expiresAt: res.discountValidUntil };
  } else if (res?.requiresDiscountPin) {
    state.discountOtp = null; // code invalide ou expiré → resaisie obligatoire la prochaine fois
  }
}

async function saveEditFacture() {
  if (state.editFactureItems.length === 0) { toast(t('facturation.min_1_article'), 'warning'); return; }
  const factureId = document.getElementById('editfact-facture-id').value;

  // Changer un prix ne demande rien ; retirer ou ajouter un article, si : la caissière voit
  // noir sur blanc ce qui part et ce qui arrive avant d'enregistrer.
  const cle = i => i.menuItemId || i.nom;
  const origine = state.editFactureOrigine || [];
  const retires = origine.filter(o => !state.editFactureItems.some(i => cle(i) === cle(o)));
  const ajoutes = state.editFactureItems.filter(i => !origine.some(o => cle(o) === cle(i)));
  if (retires.length || ajoutes.length) {
    const lignes = [
      ...retires.map(i => `− ${t('facturation.article_retire')} : ${i.nom}`),
      ...ajoutes.map(i => `+ ${t('facturation.article_ajoute')} : ${i.nom} (${fmt(i.prix)})`),
      '',
      t('facturation.prix_seul_astuce'),
    ];
    const ok = await confirmDialog(lignes.join('\n'), {
      title: t('facturation.verifier_articles'),
      confirmLabel: t('modal.save'),
    });
    if (!ok) return;
  }

  showLoader();
  const res = await api(`/api/factures/${factureId}/edit-items`, {
    method: 'POST',
    body: JSON.stringify({ items: state.editFactureItems }),
  });
  hideLoader();

  if (!res?.id) { toast(res?.error || t('commandes.modif_erreur'), 'error'); return; }
  toast(t('facturation.modifiee'), 'success');
  closeModal('edit-facture');
  loadFactures();
}

function openNewFacture() {
  // Commande éligible : toutes les parties validées + pas encore facturée
  const cmdsEligibles = state.commandes.filter(c => {
    if (state.factures.some(f => f.commandeId === c.id)) return false;
    return c.statut === 'en-preparation';
  });
  const sel = document.getElementById('new-facture-commande');
  sel.innerHTML = `<option value="">${t('facturation.select_commande_placeholder')}</option>` +
    cmdsEligibles.map(c => `<option value="${c.id}">${c.numero} – ${fmt(c.total)}${c.tableNumero ? ' – ' + escapeHtml(c.tableNumero) : ''}</option>`).join('');
  openModal('new-facture');
}

window.openNewFactureForCmd = (cmdId) => {
  const c = state.commandes.find(x => x.id === cmdId);
  if (!c) return;
  const sel = document.getElementById('new-facture-commande');
  sel.innerHTML = `<option value="${c.id}" selected>${c.numero} – ${fmt(c.total)}</option>`;
  openModal('new-facture');
};

async function saveNewFacture() {
  const commandeId   = document.getElementById('new-facture-commande').value;
  const modePaiement = document.getElementById('new-facture-mode').value;

  if (!commandeId) { toast(t('facturation.select_commande'), 'warning'); return; }

  showLoader();
  const res = await api('/api/factures', {
    method: 'POST',
    body: JSON.stringify({ commandeId, modePaiement }),
  });
  hideLoader();

  if (res?.id) {
    toast(t('facturation.generee_excl', { numero: res.numero }), 'success');
    closeModal('new-facture');
    loadFactures();
    // Afficher aperçu immédiatement
    await aperçuFacture(res.id);
  } else {
    toast(res?.error || t('facturation.generation_erreur'), 'error');
  }
}

window.openPayFacture = (id, reste) => {
  document.getElementById('pay-facture-id').value   = id;
  document.getElementById('pay-facture-info').textContent = t('facturation.reste_a_payer_info', { montant: reste });
  document.getElementById('pay-facture-prices').style.display = 'none';
  document.getElementById('btn-save-pay-facture-prices').style.display = 'none';
  state.payFactureItems = null; // tant que non ouvert, on paie au prix de la facture telle quelle
  openModal('pay-facture');
};

async function togglePayFacturePrices() {
  const panel = document.getElementById('pay-facture-prices');
  const saveBtn = document.getElementById('btn-save-pay-facture-prices');
  if (panel.style.display === 'block') {
    panel.style.display = 'none';
    saveBtn.style.display = 'none';
    return;
  }

  if (state.menu.length === 0) {
    const menu = await api('/api/menu');
    if (menu) state.menu = menu;
  }
  const id = document.getElementById('pay-facture-id').value;
  const f = state.factures.find(x => x.id === id);
  if (!f) return;

  state.payFactureItems = (f.items || []).map(i => ({ ...i }));
  renderPayFacturePrices();
  panel.style.display = 'block';
  saveBtn.style.display = 'inline-block';
}

// Sauvegarde un prix corrigé sans encaisser — distinct de "Marquer payée", qui
// reste le seul geste qui clôture la facture. Réutilise l'endpoint edit-items
// (même que le modal "Modifier la facture") : la facture doit être non payée.
async function savePayFacturePrices() {
  if (!state.payFactureItems || state.payFactureItems.length === 0) return;
  const id = document.getElementById('pay-facture-id').value;

  showLoader();
  const res = await api(`/api/factures/${id}/edit-items`, {
    method: 'POST',
    body: JSON.stringify({ items: state.payFactureItems }),
  });
  hideLoader();

  if (!res?.id) { toast(res?.error || t('facturation.enregistrement_prix_erreur'), 'error'); return; }

  state.factures = state.factures.filter(f => f.id !== id).concat(res);
  document.getElementById('pay-facture-info').textContent = t('facturation.reste_a_payer_info', { montant: fmt(res.reste) });
  toast(t('facturation.prix_enregistre'), 'success');
}

function renderPayFacturePrices() {
  const container = document.getElementById('pay-facture-items');
  container.innerHTML = state.payFactureItems.map((item, i) => `
    <div class="panier-item">
      <span class="panier-item-nom">${escapeHtml(item.nom)} <small style="color:var(--gray)">(x${item.quantite})</small></span>
      <input type="number" min="0" step="1" value="${item.prix}" style="width:90px" data-i="${i}" class="pay-price-input">
      <span class="panier-item-prix" data-sous-i="${i}">${fmt(item.sousTotal)}</span>
    </div>`).join('');

  // Écoute sur la liste entière (délégation) : pas besoin de la reconstruire à chaque frappe,
  // ce qui recréait les <input> et faisait perdre le focus/curseur après chaque caractère.
  container.oninput = function (e) {
    const inp = e.target.closest('.pay-price-input');
    if (!inp) return;
    const i = Number(inp.dataset.i);
    const prix = Math.max(0, Number(inp.value) || 0);
    state.payFactureItems[i].prix = prix;
    state.payFactureItems[i].sousTotal = prix * state.payFactureItems[i].quantite;
    container.querySelector(`[data-sous-i="${i}"]`).textContent = `${fmt(state.payFactureItems[i].sousTotal)}`;
    updatePayFactureTotals();
  };

  updatePayFactureTotals();
}

function updatePayFactureTotals() {
  const total = state.payFactureItems.reduce((s, i) => s + i.sousTotal, 0);
  document.getElementById('pay-facture-total-live').textContent = `Nouveau total : ${fmt(total)}`;
}

async function confirmPayFacture() {
  const id   = document.getElementById('pay-facture-id').value;
  const mode = document.getElementById('pay-facture-mode').value;
  const body = { modePaiement: mode };

  if (state.payFactureItems) {
    body.items = state.payFactureItems;
  }

  showLoader();
  const res = await api(`/api/factures/${id}/pay`, {
    method: 'PUT',
    body: JSON.stringify(body),
  });
  hideLoader();
  if (res?.statut === 'payee') {
    toast(t('facturation.paiement_enregistre'), 'success');
    closeModal('pay-facture');
    loadFactures();
  } else {
    toast(res?.error || t('common.error'), 'error');
  }
}

window.aperçuFacture = async (id) => {
  let f = state.factures.find(x => x.id === id);
  if (!f) {
    const res = await api(`/api/factures/${id}`);
    if (!res) return;
    f = res;
  }

  // Bon cadeau créé dès l'aperçu / impression, payé ou non (sur place, buffet, ≥ 10 000) :
  // le serveur décide et renvoie toujours le même bon si on réimprime.
  if (!f.bonFidelite && navigator.onLine && (f.items || []).some(i => i.categorie === 'Buffet') && f.total >= 10000
      && ['admin', 'caissiere', 'caissier-en-ligne'].includes(state.user?.role)) {
    const r = await api(`/api/fidelite/factures/${encodeURIComponent(id)}/bon`, { method: 'POST' });
    if (r?.bonFidelite) f = { ...f, bonFidelite: r.bonFidelite };
  }

  document.getElementById('apercu-modal-title').textContent = t('modal.apercu_facture_title');
  state.printTitle = t('print.titre_facture_defaut');

  const logoUrl = window.location.origin + '/logo-cookafrica.png';

  // Grouper les articles par catégorie pour un affichage clair
  const buffetItems   = (f.items || []).filter(i => i.categorie === 'Buffet');
  const platsItems    = (f.items || []).filter(i => i.categorie !== 'Boissons' && i.categorie !== 'Buffet');
  const boissonsItems = (f.items || []).filter(i => i.categorie === 'Boissons');

  const renderRows = items => items.map(i => `
    <tr>
      <td>${i.nom}</td>
      <td style="text-align:center">${i.quantite}</td>
      <td style="text-align:right">${fmt(i.prix)}</td>
      <td style="text-align:right"><strong>${fmt(i.sousTotal)}</strong></td>
    </tr>`).join('');

  const sectionBoissons = boissonsItems.length > 0 ? `
    <tr style="background:#eff6ff">
      <td colspan="4" style="font-weight:700;font-size:.8rem;color:#1565C0;padding:6px 8px">
        <i class="fas fa-wine-glass-alt"></i> ${t('print.section_boissons')}
      </td>
    </tr>
    ${renderRows(boissonsItems)}` : '';

  const sectionPlats = platsItems.length > 0 ? `
    <tr style="background:#fdf4f0">
      <td colspan="4" style="font-weight:700;font-size:.8rem;color:var(--primary);padding:6px 8px">
        <i class="fas fa-utensils"></i> ${t('print.section_plats')}
      </td>
    </tr>
    ${renderRows(platsItems)}` : '';

  const sectionBuffet = buffetItems.length > 0 ? `
    <tr style="background:#fefce8">
      <td colspan="4" style="font-weight:700;font-size:.8rem;color:#a16207;padding:6px 8px">
        <i class="fas fa-utensils"></i> ${t('print.section_buffet')}
      </td>
    </tr>
    ${renderRows(buffetItems)}` : '';

  document.getElementById('facture-print-area').innerHTML = `
    <div class="facture-print">
      <div class="facture-print-header">
        <img src="${logoUrl}" alt="Cook Africa" style="height:72px;margin-bottom:6px;display:block;margin-left:auto;margin-right:auto"
             onerror="this.style.display='none'">
        <p style="margin-top:4px;font-size:.9rem"><strong>${t('print.facture_titre', { numero: f.numero })}</strong></p>
        <p style="font-size:.78rem;color:var(--gray)">${t('print.date_label', { date: fmtDateOnly(f.date) })}</p>
        ${f.tableNumero ? `<p style="font-size:.78rem"><strong>${t('print.table_label')}</strong> ${escapeHtml(f.tableNumero)}</p>` : ''}
        ${f.commandeNumero ? `<p style="font-size:.78rem;color:var(--gray)">${t('print.commande_label', { numero: f.commandeNumero })}</p>` : ''}
        ${f.serveurNom ? `<p style="font-size:.78rem">${t('print.servi_par')} <strong>${escapeHtml(f.serveurNom)}</strong></p>` : ''}
        ${f.caissiereName ? `<p style="font-size:.78rem"><i class="fas fa-user-tie"></i> ${t('print.caissiere_label')} <strong>${f.caissiereName}</strong></p>` : ''}
      </div>
      <table class="facture-items">
        <thead><tr><th>${t('print.th_article')}</th><th>${t('print.th_qte')}</th><th>${t('print.th_prix_unit')}</th><th>${t('print.th_sous_total')}</th></tr></thead>
        <tbody>${sectionPlats}${sectionBuffet}${sectionBoissons}</tbody>
      </table>
      <table class="facture-totaux">
        <tr class="facture-total-final">
          <td><strong>${t('print.total')}</strong></td>
          <td><strong>${fmt(f.total)}</strong></td>
        </tr>
        ${f.reste > 0
          ? `<tr><td style="color:var(--danger)"><strong>${t('print.reste_a_payer')}</strong></td><td style="color:var(--danger)"><strong>${fmt(f.reste)}</strong></td></tr>`
          : ''}
      </table>
      <div style="margin-top:14px;padding-top:10px;border-top:1px dashed var(--border);font-size:.78rem;color:var(--gray)">
        <p>${t('print.mode_paiement_label')} <strong>${f.modePaiement || '—'}</strong></p>
        <p style="margin-top:6px;text-align:center">${t('print.merci')}</p>
        <p style="font-size:.7rem;text-align:center;margin-top:4px">${t('print.tagline')}</p>
      </div>
      ${blocBonFidelite(f)}
    </div>`;

  openModal('apercu-facture');
};

// ─── Bons fidélité « loterie » (QR sous le reçu) ─────────────────────────────
// Le serveur crée le bon à l'encaissement (sur place, buffet, ≥ 10 000) et ne renvoie que
// le code et la validité : le lot reste secret jusqu'au scan en caisse. Le QR contient une
// URL de l'app (?bon=CODE) : scanné avec l'appareil photo d'un téléphone connecté, il ouvre
// directement la vérification ; sinon, l'écran « Scanner un bon » de la facturation.
const urlBon = (code) => `${window.location.origin}/?bon=${encodeURIComponent(code)}`;

function qrSvg(texte) {
  if (typeof window.qrcode !== 'function') return '';
  const qr = window.qrcode(0, 'M');
  qr.addData(texte);
  qr.make();
  return qr.createSvgTag({ cellSize: 3, margin: 2, scalable: true });
}

function blocBonFidelite(f) {
  const b = f.bonFidelite;
  if (!b || !b.code) return '';
  return `
    <div class="bon-fidelite" style="margin-top:10px;padding-top:8px;border-top:2px dashed #000;text-align:center">
      <p style="font-size:1rem;font-weight:800;letter-spacing:1px">${t('fidelite.recu_titre')}</p>
      <p style="font-size:.78rem">${t('fidelite.recu_texte')}</p>
      <div style="width:34mm;max-width:60%;margin:6px auto">${qrSvg(urlBon(b.code))}</div>
      <p style="font-size:.85rem;font-weight:800;letter-spacing:2px">${escapeHtml(b.code)}</p>
      <p style="font-size:.68rem">${t('fidelite.recu_validite', { debut: fmtDateOnly(b.valableDes), fin: fmtDateOnly(b.expireLe) })}</p>
    </div>`;
}

let scanFlux = null;
function arreterScan() {
  if (scanFlux) { scanFlux.getTracks().forEach(tr => tr.stop()); scanFlux = null; }
  const v = document.getElementById('bon-video');
  if (v) { v.srcObject = null; v.style.display = 'none'; }
}

// Accepte un code brut ou l'URL complète lue dans le QR.
function codeDepuisTexte(txt) {
  const s = String(txt || '').trim();
  try { const u = new URL(s); if (u.searchParams.get('bon')) return u.searchParams.get('bon'); } catch { /* pas une URL */ }
  return s;
}

async function verifierBon(brut) {
  const code = codeDepuisTexte(brut).toUpperCase().replace(/[^A-Z0-9]/g, '');
  const zone = document.getElementById('bon-resultat');
  const btn = document.getElementById('btn-bon-valider');
  btn.style.display = 'none';
  document.getElementById('bon-facture-zone').style.display = 'none';
  if (!code) return;
  document.getElementById('bon-code').value = code;
  zone.innerHTML = '<p style="color:var(--gray)">…</p>';
  const r = await api(`/api/fidelite/bons/${encodeURIComponent(code)}`);
  if (!r) { zone.innerHTML = ''; return; }
  const b = r.bon;
  zone.innerHTML = `
    <div style="padding:12px;border-radius:8px;text-align:center;background:${r.valide ? '#ecfdf5' : '#fef2f2'};color:${r.valide ? '#065f46' : '#991b1b'}">
      <p style="font-size:1.15rem;font-weight:700"><i class="fas ${r.valide ? 'fa-gift' : 'fa-times-circle'}"></i> ${escapeHtml(r.message)}</p>
      ${b ? `<p style="font-size:.8rem;margin-top:6px;color:var(--gray)">${t('fidelite.facture_origine', { numero: escapeHtml(b.factureNumero || ''), date: fmtDateOnly(b.date), montant: fmt(b.montantFacture) })}</p>` : ''}
    </div>`;
  if (!r.valide) return;
  // Factures en cours (non payées), la plus récente d'abord, sauf celle qui a fait gagner le bon.
  const liste = (await api('/api/factures?statut=partielle')) || [];
  const enCours = liste.filter(x => x.id !== b.factureId)
    .sort((a, c) => String(c.createdAt || '').localeCompare(String(a.createdAt || '')));
  const sel = document.getElementById('bon-facture');
  sel.innerHTML = enCours.length
    ? enCours.map(x => `<option value="${x.id}">${escapeHtml(x.numero)}${x.tableNumero ? ` — table ${escapeHtml(x.tableNumero)}` : ''} — ${fmt(x.total)}</option>`).join('')
    : `<option value="">${t('fidelite.aucune_facture')}</option>`;
  document.getElementById('bon-facture-zone').style.display = 'block';
  if (enCours.length) { btn.style.display = 'inline-block'; btn.dataset.code = code; }
}

async function utiliserBon() {
  const code = document.getElementById('btn-bon-valider').dataset.code;
  const factureId = document.getElementById('bon-facture').value;
  if (!code || !factureId) return;
  showLoader();
  const r = await api(`/api/fidelite/bons/${encodeURIComponent(code)}/utiliser`, { method: 'POST', body: JSON.stringify({ factureId }) });
  hideLoader();
  if (!r) return;
  toast(r.message, r.valide ? 'success' : 'error');
  if (!r.valide) return;
  document.getElementById('btn-bon-valider').style.display = 'none';
  document.getElementById('bon-facture-zone').style.display = 'none';
  document.getElementById('bon-resultat').innerHTML = `<div style="padding:12px;border-radius:8px;text-align:center;background:#ecfdf5;color:#065f46;font-weight:700"><i class="fas fa-check-circle"></i> ${escapeHtml(r.message)}</div>`;
  if (state.currentPage === 'facturation') loadFactures();
}

const LIBELLES_PALIER = { bronze: '10 000 – 19 999', argent: '20 000 – 39 999', or: '40 000 et +' };
async function chargerStatsBons() {
  const zone = document.getElementById('rapport-bons');
  if (!zone) return;
  const debut = document.getElementById('rapp-start').value;
  const fin = document.getElementById('rapp-end').value;
  const q = new URLSearchParams();
  if (debut) q.set('debut', debut);
  if (fin) q.set('fin', fin);
  const s = await api(`/api/fidelite/stats?${q}`);
  if (!s) { zone.textContent = ''; return; }
  if (!s.distribues) { zone.textContent = 'Aucun bon distribué sur cette période.'; return; }
  const ligne = (lib, d, u, extra = '') => `<tr><td>${lib}</td><td style="text-align:center">${d}</td><td style="text-align:center">${u}</td><td style="text-align:center">${d ? Math.round((u / d) * 100) : 0} %</td>${extra}</tr>`;
  zone.innerHTML = `
    <div style="display:flex;gap:12px;flex-wrap:wrap;margin-bottom:12px;color:var(--text)">
      <div class="stat-card" style="flex:1;min-width:140px;padding:12px;border:1px solid var(--border);border-radius:8px"><div style="font-size:1.5rem;font-weight:700">${s.distribues}</div><div style="color:var(--gray);font-size:.85rem">bons imprimés</div></div>
      <div class="stat-card" style="flex:1;min-width:140px;padding:12px;border:1px solid var(--border);border-radius:8px"><div style="font-size:1.5rem;font-weight:700">${s.utilises}</div><div style="color:var(--gray);font-size:.85rem">clients revenus (bons utilisés)</div></div>
      <div class="stat-card" style="flex:1;min-width:140px;padding:12px;border:1px solid var(--border);border-radius:8px"><div style="font-size:1.5rem;font-weight:700">${s.tauxRetour} %</div><div style="color:var(--gray);font-size:.85rem">taux de retour</div></div>
      <div class="stat-card" style="flex:1;min-width:140px;padding:12px;border:1px solid var(--border);border-radius:8px"><div style="font-size:1.5rem;font-weight:700">${fmt(s.offert)}</div><div style="color:var(--gray);font-size:.85rem">coût des cadeaux offerts</div></div>
    </div>
    <div class="table-wrapper"><table class="data-table">
      <thead><tr><th>Lot</th><th>Gagnés</th><th>Utilisés</th><th>Retour</th><th>Coût</th></tr></thead>
      <tbody>${Object.values(s.parLot).map(l => ligne(escapeHtml(l.libelle), l.distribues, l.utilises, `<td style="text-align:right">${fmt(l.offert)}</td>`)).join('')}</tbody>
    </table></div>
    <div class="table-wrapper" style="margin-top:10px"><table class="data-table">
      <thead><tr><th>Addition d'origine</th><th>Bons</th><th>Utilisés</th><th>Retour</th></tr></thead>
      <tbody>${['bronze', 'argent', 'or'].filter(p => s.parPalier[p]).map(p => ligne(LIBELLES_PALIER[p], s.parPalier[p].distribues, s.parPalier[p].utilises)).join('')}</tbody>
    </table></div>`;
}
document.getElementById('btn-load-rapport')?.addEventListener('click', chargerStatsBons);

async function ouvrirScanBon(codeInitial) {
  document.getElementById('bon-resultat').innerHTML = '';
  document.getElementById('btn-bon-valider').style.display = 'none';
  document.getElementById('bon-code').value = codeInitial || '';
  openModal('bon-fidelite');
  if (codeInitial) { verifierBon(codeInitial); return; }

  const aide = document.getElementById('bon-camera-aide');
  aide.style.display = 'none';
  if (!('BarcodeDetector' in window) || !navigator.mediaDevices?.getUserMedia) { aide.style.display = 'block'; return; }
  try {
    const detecteur = new window.BarcodeDetector({ formats: ['qr_code'] });
    scanFlux = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' } });
    const v = document.getElementById('bon-video');
    v.srcObject = scanFlux;
    v.style.display = 'block';
    await v.play();
    const boucle = async () => {
      if (!scanFlux) return;
      try {
        const lus = await detecteur.detect(v);
        if (lus.length) { arreterScan(); verifierBon(lus[0].rawValue); return; }
      } catch { /* image pas prête */ }
      setTimeout(boucle, 300);
    };
    boucle();
  } catch {
    arreterScan();
    aide.style.display = 'block';
  }
}

document.getElementById('btn-scan-bon')?.addEventListener('click', () => ouvrirScanBon());
document.getElementById('btn-bon-verifier')?.addEventListener('click', () => { arreterScan(); verifierBon(document.getElementById('bon-code').value); });
document.getElementById('bon-code')?.addEventListener('keydown', (e) => { if (e.key === 'Enter') { arreterScan(); verifierBon(e.target.value); } });
document.getElementById('btn-bon-valider')?.addEventListener('click', utiliserBon);
document.querySelectorAll('[data-modal="bon-fidelite"]').forEach(b => b.addEventListener('click', arreterScan));

// QR scanné avec l'appareil photo du téléphone : l'app s'ouvre sur /?bon=CODE.
// Le code reste dans l'URL jusqu'à ce qu'un membre de la caisse soit connecté (appelé à la
// fin de loginFlow — fonction hoistée, pas de const ici : loginFlow peut tourner avant).
function traiterBonEnAttente() {
  const code = new URLSearchParams(window.location.search).get('bon');
  if (!code || !['admin', 'caissiere', 'caissier-en-ligne'].includes(state.user?.role)) return;
  history.replaceState(null, '', window.location.pathname + window.location.hash);
  ouvrirScanBon(code);
}

function printFacture() {
  const content = document.getElementById('facture-print-area').innerHTML;
  const logoUrl = window.location.origin + '/logo-cookafrica.png';
  const w = window.open('', '_blank');
  w.document.write(`<!DOCTYPE html><html><head><title>${escapeHtml(state.printTitle || t('print.titre_facture_defaut'))}</title>
    <style>
      /* Format pensé pour une imprimante thermique 58mm — pas de couleurs de fond
         (invisibles si "imprimer les couleurs d'arrière-plan" est désactivé, ce qui est le
         cas par défaut dans la plupart des navigateurs) : uniquement du noir sur blanc, avec
         bordures/gras pour structurer, comme un vrai ticket de caisse. Largeur imprimable
         réduite à 50mm (papier 58mm avec ~4mm de marge de chaque côté, comme pour le format
         80mm précédent) — tout le contenu texte/tableau est resserré en conséquence pour ne
         plus être coupé sur les bords. */
      @page { size: 58mm auto; margin: 0; }
      * { box-sizing: border-box; }
      body {
        font-family: 'Courier New', Consolas, monospace;
        width: 50mm; margin: 0 auto; padding: 1.5mm 3mm;
        font-size: 9px; color: #000; font-weight: 700;
      }
      p { margin: 2px 0; }
      .facture-print-header { text-align: center; margin-bottom: 8px; padding-bottom: 6px; border-bottom: 1px dashed #000; }
      .facture-print-header img { max-width: 32mm; height: auto !important; }
      .facture-items { width: 100%; border-collapse: collapse; margin-bottom: 8px; font-size: 9px; }
      .facture-items th { border-bottom: 1px solid #000; padding: 2px 1px; text-align: left; font-weight: 700; }
      .facture-items td { padding: 2px 1px; border-bottom: 1px dashed #999; }
      .facture-totaux { width: 100%; margin-top: 4px; }
      .facture-totaux td { padding: 2px; }
      .facture-totaux td:last-child { text-align: right; font-weight: bold; }
      .facture-total-final td { font-size: 11px; border-top: 1px solid #000; padding-top: 4px; }
      @media print { button { display: none; } }
      /* Imprime 2 exemplaires en un seul clic, sans passer par le champ "copies" de la
         boîte de dialogue (à refaire à chaque fois sinon) : chaque copie est une page
         distincte, que l'imprimante thermique coupe automatiquement entre les deux si
         la coupe auto est activée. */
      .print-copy { page-break-after: always; break-after: page; }
      .print-copy:last-of-type { page-break-after: auto; break-after: auto; }
      /* Dans le flux normal (pas en position absolue) : le badge occupe sa propre
         ligne au-dessus de l'en-tête, donc il ne peut jamais chevaucher le logo,
         quelle que soit sa taille. */
      .print-copy-label-row { text-align: right; margin-bottom: 4mm; }
      .print-copy-label {
        display: inline-block;
        font-size: 8px; font-weight: 700; letter-spacing: .5px;
        border: 1px solid #000; border-radius: 3px; padding: 1px 4px;
      }
    </style>
  </head><body>
    <div class="print-copy">
      <div class="print-copy-label-row"><span class="print-copy-label">CLIENT</span></div>
      ${content}
    </div>
    <div class="print-copy">
      <div class="print-copy-label-row"><span class="print-copy-label">CAISSE</span></div>
      ${content}
    </div>
  </body></html>`);
  w.document.close();

  // Le logo est chargé de façon asynchrone dans cette fenêtre toute neuve : lancer
  // w.print() immédiatement après document.close() imprime souvent avant que
  // l'image soit arrivée, laissant un espace vide à la place du logo. On attend
  // que toutes les images soient chargées (ou en échec) avant d'imprimer, avec un
  // filet de sécurité si le réseau traîne, pour ne jamais bloquer l'impression.
  let printed = false;
  const doPrint = () => { if (printed) return; printed = true; w.print(); };

  const images = Array.from(w.document.images);
  if (images.length === 0) {
    doPrint();
  } else {
    let remaining = images.length;
    const onImageSettled = () => { if (--remaining <= 0) doPrint(); };
    images.forEach(img => {
      if (img.complete) onImageSettled();
      else { img.addEventListener('load', onImageSettled); img.addEventListener('error', onImageSettled); }
    });
    setTimeout(doPrint, 2500);
  }
}

// ─── MENU ──────────────────────────────────────────────

// Types de boisson du rapport (même liste que server/utils/typesBoisson.js). Une boisson sans
// type choisi est classée d'après son nom par le serveur.
const TYPES_BOISSON = ['eau', 'jus', 'soda', 'biere', 'vin', 'champagne', 'spiritueux', 'chaud', 'autre'];
const labelTypeBoisson = (type) => t(`boissons.type.${type}`);

// Le choix du type n'a de sens que pour une boisson : affiché seulement pour cette catégorie.
function syncChampTypeBoisson() {
  const estBoisson = document.getElementById('plat-categorie').value === 'Boissons';
  document.getElementById('plat-type-boisson-group').style.display = estBoisson ? '' : 'none';
}

// Marge unitaire affichée sous le prix d'achat, pendant la saisie.
function majMargePlat() {
  const el = document.getElementById('plat-marge-info');
  if (!el) return;
  const prix = Number(document.getElementById('plat-prix').value);
  const pa = document.getElementById('plat-prix-achat').value.trim();
  if (pa === '' || !(prix > 0)) { el.textContent = ''; return; }
  const marge = prix - Number(pa);
  el.textContent = marge > 0
    ? `Marge : ${fmt(marge)} par bouteille (${Math.round((marge * 100) / prix)} % du prix de vente)`
    : 'Attention : vendue à perte ou sans marge';
  el.style.color = marge > 0 ? 'var(--gray)' : 'var(--danger)';
}
document.getElementById('plat-prix-achat')?.addEventListener('input', majMargePlat);
document.getElementById('plat-prix')?.addEventListener('input', majMargePlat);

function remplirTypesBoisson(valeur) {
  const sel = document.getElementById('plat-type-boisson');
  sel.innerHTML = `<option value="">${escapeHtml(t('boissons.type_auto'))}</option>` +
    TYPES_BOISSON.map(ty => `<option value="${ty}">${escapeHtml(labelTypeBoisson(ty))}</option>`).join('');
  sel.value = valeur || '';
  syncChampTypeBoisson();
}

async function loadMenu() {
  showLoader();
  const menu = await api('/api/menu');
  hideLoader();
  if (!menu) return;
  state.menu = menu;

  // Reconstruire le filtre catégorie à partir des catégories existantes
  const sel = document.getElementById('filter-menu-cat');
  const currentVal = sel.value;
  const cats = [...new Set(menu.map(m => m.categorie).filter(Boolean))].sort();
  sel.innerHTML = `<option value="">${t('menu.all_categories')}</option>` +
    cats.map(c => `<option value="${c}"${c === currentVal ? ' selected' : ''}>${c}</option>`).join('');

  // Synchroniser aussi le select du formulaire plat avec les catégories connues
  const platCatSel = document.getElementById('plat-categorie');
  if (platCatSel) {
    const defaults = ['Plats', 'Entrées', 'Accompagnement', 'Sauce', 'Desserts', 'Buffet', 'Boissons'];
    const allCats  = [...new Set([...defaults, ...cats])].sort();
    const prev = platCatSel.value;
    platCatSel.innerHTML = allCats
      .map(c => `<option value="${c}"${c === prev ? ' selected' : ''}>${c}</option>`).join('');
  }

  renderMenu(menu);
}

function renderMenu(menu) {
  const catFilter = document.getElementById('filter-menu-cat')?.value || '';
  const q = (document.getElementById('filter-menu-recherche')?.value || '').trim().toLowerCase();

  let filtered = catFilter ? menu.filter(m => m.categorie === catFilter) : menu;
  if (q) filtered = filtered.filter(m => m.nom.toLowerCase().includes(q));

  const grid = document.getElementById('menu-grid');

  if (filtered.length === 0) {
    grid.innerHTML = `<div class="empty-state" style="grid-column:1/-1"><i class="fas fa-book-open"></i><p>${q ? t('menu.aucun_resultat') : t('menu.aucun_plat')}</p></div>`;
    return;
  }

  grid.innerHTML = filtered.map(m => `
    <div class="menu-card ${m.disponible ? '' : 'indisponible'}">
      <div class="menu-card-cat">${m.categorie}${m.categorie === 'Boissons' && m.typeBoisson ? ` · ${escapeHtml(labelTypeBoisson(m.typeBoisson))}` : ''}</div>
      <div class="menu-card-nom">${m.nom}</div>
      <div class="menu-card-desc">${m.description || ''}</div>
      <div class="menu-card-footer">
        <div class="menu-card-prix">${fmt(m.prix)}</div>
        <div style="display:flex;gap:6px;align-items:center">
          <span class="badge-status ${m.disponible ? 'disponible' : 'annulee'}" style="font-size:.7rem">
            ${m.disponible ? 'Dispo' : 'Indispo'}
          </span>
          ${m.enLigne === false ? `<span class="badge-status" style="font-size:.7rem" title="${t('menu.sur_place_title')}"><i class="fas fa-store"></i> ${t('menu.sur_place')}</span>` : ''}
          ${state.user?.role === 'admin' ? `
            <button class="btn btn-secondary btn-sm" onclick="editPlat('${m.id}')">
              <i class="fas fa-edit"></i>
            </button>
            <button class="btn btn-danger btn-sm" onclick="deletePlat('${m.id}')">
              <i class="fas fa-trash"></i>
            </button>` : ''}
        </div>
      </div>
    </div>`).join('');
}

window.editPlat = (id) => {
  const m = state.menu.find(x => x.id === id);
  if (!m) return;
  document.getElementById('modal-plat-title').textContent = t('menu.modifier_plat');
  document.getElementById('plat-id').value          = m.id;
  document.getElementById('plat-nom').value         = m.nom;
  document.getElementById('plat-categorie').value   = m.categorie;
  document.getElementById('plat-prix').value        = m.prix;
  document.getElementById('plat-disponible').value  = String(m.disponible);
  document.getElementById('plat-description').value = m.description || '';
  document.getElementById('plat-en-ligne').value    = String(m.enLigne !== false);
  remplirTypesBoisson(m.typeBoisson);
  document.getElementById('plat-prix-achat').value = m.prixAchat ?? '';
  majMargePlat();
  const jours = m.joursDisponibles || [];
  document.querySelectorAll('.plat-jour').forEach(cb => { cb.checked = jours.includes(cb.value); });
  openModal('plat');
};

function openNewPlat() {
  document.getElementById('modal-plat-title').textContent = t('menu.nouveau_plat_titre');
  document.getElementById('form-plat').reset();
  document.getElementById('plat-id').value = '';
  remplirTypesBoisson('');
  document.getElementById('plat-prix-achat').value = '';
  majMargePlat();
  openModal('plat');
}

async function savePlat() {
  const id = document.getElementById('plat-id').value;
  const body = {
    nom:         document.getElementById('plat-nom').value.trim(),
    categorie:   document.getElementById('plat-categorie').value,
    prix:        Number(document.getElementById('plat-prix').value),
    disponible:  document.getElementById('plat-disponible').value === 'true',
    description: document.getElementById('plat-description').value.trim(),
    enLigne:     document.getElementById('plat-en-ligne').value === 'true',
    joursDisponibles: [...document.querySelectorAll('.plat-jour:checked')].map(cb => cb.value),
    // Hors boissons : pas de type (null) ; '' = automatique, d'après le nom.
    typeBoisson: document.getElementById('plat-categorie').value === 'Boissons'
      ? (document.getElementById('plat-type-boisson').value || null) : null,
  };
  // Prix d'achat (marge des boissons, page Rentabilité) : envoyé seulement pour une boisson.
  if (body.categorie === 'Boissons') {
    const pa = document.getElementById('plat-prix-achat').value.trim();
    body.prixAchat = pa === '' ? null : Number(pa);
  }
  if (!body.nom || !body.prix) { toast(t('menu.nom_prix_requis'), 'warning'); return; }

  showLoader();
  const res = id
    ? await api(`/api/menu/${id}`, { method: 'PUT',  body: JSON.stringify(body) })
    : await api('/api/menu',        { method: 'POST', body: JSON.stringify(body) });
  hideLoader();

  if (res?.id || res?.nom) {
    toast(id ? t('menu.plat_maj') : t('menu.plat_cree'), 'success');
    closeModal('plat');
    loadMenu();
  } else {
    toast(res?.error || t('common.error'), 'error');
  }
}

window.deletePlat = async (id) => {
  const m = state.menu.find(x => x.id === id);
  if (!m) return;
  if (!(await confirmDialog(t('menu.supprimer_confirm', { nom: m.nom }), { danger: true }))) return;

  showLoader();
  const res = await api(`/api/menu/${id}`, { method: 'DELETE' });
  hideLoader();

  if (res?.message) {
    toast(res.message, 'success');
    state.menu = state.menu.filter(x => x.id !== id);
    renderMenu(state.menu);
  } else {
    toast(res?.error || t('common.error'), 'error');
  }
};

async function seedMenu() {
  if (!(await confirmDialog(t('menu.init_confirm')))) return;
  showLoader();
  const res = await api('/api/menu/seed', { method: 'POST', body: '{}' });
  hideLoader();
  if (res?.message) { toast(res.message, 'success'); loadMenu(); }
  else toast(res?.error || t('common.error'), 'error');
}

// ─── RÉSERVATIONS ──────────────────────────────────────

async function loadReservations() {
  showLoader();
  const reservations = await api('/api/reservations');
  hideLoader();
  if (!reservations) return;
  state.reservations = reservations;
  renderReservations(reservations);
}

function badgeReservationStatut(statut) {
  return statut === 'facturee'
    ? `<span class="badge-status payee">${t('reservations.badge_facturee')}</span>`
    : `<span class="badge-status en-attente">${t('reservations.badge_en_attente')}</span>`;
}

function renderReservations(reservations) {
  const tbody = document.getElementById('reservations-tbody');
  if (reservations.length === 0) {
    tbody.innerHTML = `<tr><td colspan="9" style="text-align:center;padding:32px;color:var(--gray)">${t('reservations.aucune')}</td></tr>`;
    return;
  }

  tbody.innerHTML = reservations.map(r => {
    const nomClient = `${r.prenom || ''} ${r.nom}`.trim();
    const canFacturer = r.statut !== 'facturee';
    return `
    <tr>
      <td data-label="${t('reservations.th_evenement')}"><strong>${escapeHtml(r.nomEvenement)}</strong>${r.menu ? `<div style="font-size:.78rem;color:var(--gray);margin-top:2px">${escapeHtml(r.menu)}</div>` : ''}</td>
      <td data-label="${t('commandes.dl_client')}">${escapeHtml(nomClient)}${r.contact ? `<div style="font-size:.78rem;color:var(--gray)">${escapeHtml(r.contact)}</div>` : ''}</td>
      <td data-label="${t('reservations.th_salle')}">${escapeHtml(r.salle) || '—'}</td>
      <td data-label="${t('reservations.th_jourj')}" style="font-size:.85rem">${fmtDateOnly(r.dateEvenement)}</td>
      <td data-label="${t('reservations.th_montant')}"><strong>${fmt(r.montantGlobal)}</strong></td>
      <td data-label="${t('reservations.th_avance')}">${fmt(r.avance)}</td>
      <td data-label="${t('facturation.th_reste')}" style="color:${r.reste > 0 ? 'var(--danger)' : 'var(--success)'};font-weight:700">${fmt(r.reste)}</td>
      <td data-label="${t('common.status')}">${badgeReservationStatut(r.statut)}</td>
      <td data-label="${t('common.actions')}">
        <button class="btn btn-secondary btn-sm" onclick="apercuReservation('${r.id}')" title="${t('reservations.imprimer_recu')}"><i class="fas fa-print"></i></button>
        ${r.statut !== 'facturee' ? `<button class="btn btn-secondary btn-sm" onclick="editReservation('${r.id}')" title="${t('common.modifier')}"><i class="fas fa-edit"></i></button>` : ''}
        ${canFacturer ? `<button class="btn btn-accent btn-sm" onclick="facturerReservation('${r.id}')" title="${t('reservations.generer_facture_jourj')}"><i class="fas fa-receipt"></i> ${t('commandes.facturer_btn')}</button>` : ''}
        ${r.statut === 'facturee' ? `<button class="btn btn-success btn-sm" onclick="payerReservationFacture('${r.id}')" title="${t('reservations.encaisser_reste')}"><i class="fas fa-check"></i> ${t('facturation.payer')}</button>` : ''}
        <button class="btn btn-danger btn-sm" onclick="deleteReservation('${r.id}')" title="${t('common.supprimer')}"><i class="fas fa-trash"></i></button>
      </td>
    </tr>`;
  }).join('');
}

async function openNewReservation() {
  document.getElementById('modal-reservation-title').textContent = t('reservations.new');
  document.getElementById('form-reservation').reset();
  document.getElementById('resa-id').value = '';
  document.getElementById('resa-date-reservation').value = today();
  if (state.menu.length === 0) {
    const menu = await api('/api/menu');
    if (menu) state.menu = menu;
  }
  resaMenuPicker.reset();
  state.resaMenuItems = [];
  state.resaMenuBaseText = '';
  renderResaMenuItems();
  updateResaRestePreview();
  openModal('reservation');
}

// Ajoute un plat du catalogue (menu enregistré en base) au champ "Menu" de la réservation,
// avec une quantité (incrémentée si le plat est déjà dans la liste), au lieu de tout saisir
// à la main. Le texte libre déjà présent (saisie manuelle ou réservation existante en
// édition) est conservé comme préfixe — voir renderResaMenuItems().
function addToResaMenu(id, nom) {
  const existing = state.resaMenuItems.find(i => i.menuItemId === id);
  if (existing) existing.quantite++;
  else state.resaMenuItems.push({ menuItemId: id, nom, quantite: 1 });
  renderResaMenuItems();
}

window.updateResaMenuItemQty = (i, qty) => {
  const q = Math.max(1, parseInt(qty, 10) || 1);
  state.resaMenuItems[i].quantite = q;
  renderResaMenuItems();
};

window.removeResaMenuItem = (i) => {
  state.resaMenuItems.splice(i, 1);
  renderResaMenuItems();
};

function renderResaMenuItems() {
  const container = document.getElementById('resa-menu-items');
  container.innerHTML = state.resaMenuItems.map((item, i) => `
    <div class="panier-item">
      <input class="panier-qty" type="number" min="1" max="99" value="${item.quantite}"
        onchange="updateResaMenuItemQty(${i}, this.value)">
      <span class="panier-item-nom">${escapeHtml(item.nom)}</span>
      <button class="panier-item-remove" onclick="removeResaMenuItem(${i})">
        <i class="fas fa-trash"></i>
      </button>
    </div>`).join('');

  const chipsText = state.resaMenuItems.map(i => `${i.quantite}x ${i.nom}`).join(', ');
  document.getElementById('resa-menu').value = state.resaMenuBaseText
    ? (chipsText ? `${state.resaMenuBaseText}, ${chipsText}` : state.resaMenuBaseText)
    : chipsText;
}

window.editReservation = async (id) => {
  const r = state.reservations.find(x => x.id === id);
  if (!r) return;
  document.getElementById('modal-reservation-title').textContent = t('reservations.modifier_titre');
  document.getElementById('resa-id').value = r.id;
  document.getElementById('resa-nom-evenement').value = r.nomEvenement;
  document.getElementById('resa-salle').value = r.salle || '';
  document.getElementById('resa-nom').value = r.nom;
  document.getElementById('resa-prenom').value = r.prenom || '';
  document.getElementById('resa-contact').value = r.contact || '';
  document.getElementById('resa-email').value = r.email || '';
  document.getElementById('resa-date-reservation').value = r.dateReservation || '';
  document.getElementById('resa-date-evenement').value = r.dateEvenement;
  document.getElementById('resa-menu').value = r.menu || '';
  document.getElementById('resa-montant').value = r.montantGlobal;
  document.getElementById('resa-avance').value = r.avance;
  if (state.menu.length === 0) {
    const menu = await api('/api/menu');
    if (menu) state.menu = menu;
  }
  resaMenuPicker.reset();
  // Le texte déjà présent (saisi à la main ou lors d'une précédente édition) est préservé
  // comme préfixe tant qu'aucun plat n'est ajouté via la recherche — voir renderResaMenuItems().
  state.resaMenuItems = [];
  state.resaMenuBaseText = r.menu || '';
  document.getElementById('resa-menu-items').innerHTML = '';
  updateResaRestePreview();
  openModal('reservation');
};

function updateResaRestePreview() {
  const montant = Number(document.getElementById('resa-montant').value) || 0;
  const avance  = Number(document.getElementById('resa-avance').value) || 0;
  const reste   = Math.max(0, montant - avance);
  document.getElementById('resa-reste-preview').textContent = `${fmt(reste)}`;
}

async function saveReservation() {
  const id = document.getElementById('resa-id').value;
  const body = {
    nomEvenement:     document.getElementById('resa-nom-evenement').value.trim(),
    salle:            document.getElementById('resa-salle').value.trim(),
    nom:              document.getElementById('resa-nom').value.trim(),
    prenom:           document.getElementById('resa-prenom').value.trim(),
    contact:          document.getElementById('resa-contact').value.trim(),
    email:            document.getElementById('resa-email').value.trim(),
    dateReservation:  document.getElementById('resa-date-reservation').value,
    dateEvenement:    document.getElementById('resa-date-evenement').value,
    menu:             document.getElementById('resa-menu').value.trim(),
    montantGlobal:    Number(document.getElementById('resa-montant').value),
    avance:           Number(document.getElementById('resa-avance').value) || 0,
  };

  if (!body.nomEvenement || !body.nom || !body.dateEvenement || !body.montantGlobal) {
    toast(t('reservations.champs_requis'), 'warning');
    return;
  }

  showLoader();
  const res = id
    ? await api(`/api/reservations/${id}`, { method: 'PUT',  body: JSON.stringify(body) })
    : await api('/api/reservations',        { method: 'POST', body: JSON.stringify(body) });
  hideLoader();

  if (res?.id) {
    toast(id ? t('reservations.maj') : t('reservations.creee'), 'success');
    closeModal('reservation');
    await loadReservations();
    if (!id) apercuReservation(res.id); // nouvelle réservation → propose aussitôt le reçu à imprimer
  } else {
    toast(res?.error || t('common.error'), 'error');
  }
}

window.deleteReservation = async (id) => {
  const r = state.reservations.find(x => x.id === id);
  if (!r) return;
  if (!(await confirmDialog(t('reservations.supprimer_confirm', { nom: r.nomEvenement }), { danger: true }))) return;

  showLoader();
  const res = await api(`/api/reservations/${id}`, { method: 'DELETE' });
  hideLoader();

  if (res?.message) {
    toast(res.message, 'success');
    loadReservations();
  } else {
    toast(res?.error || t('common.error'), 'error');
  }
};

window.facturerReservation = async (id) => {
  const r = state.reservations.find(x => x.id === id);
  if (!r) return;
  if (!(await confirmDialog(t('reservations.facturer_confirm', { date: fmtDateOnly(r.dateEvenement), nom: r.nomEvenement })))) return;

  showLoader();
  const res = await api(`/api/reservations/${id}/facturer`, { method: 'POST', body: '{}' });
  hideLoader();

  if (res?.facture?.id) {
    toast(t('reservations.facture_generee', { numero: res.facture.numero }), 'success');
    await loadReservations();
    state.factures.push(res.facture);
    aperçuFacture(res.facture.id);
  } else {
    toast(res?.error || t('common.error'), 'error');
  }
};

// Encaisse le reste à payer d'une réservation déjà facturée — va chercher la facture à jour
// (le "reste" affiché dans le tableau des réservations est un instantané pris à la
// facturation, la source vivante du paiement est désormais la facture elle-même, comme pour
// toute facture issue d'une commande) puis réutilise le même modal de paiement que Facturation.
window.payerReservationFacture = async (id) => {
  const r = state.reservations.find(x => x.id === id);
  if (!r?.factureId) return;

  showLoader();
  const facture = await api(`/api/factures/${r.factureId}`);
  hideLoader();
  if (!facture) return;

  if (facture.statut === 'payee') {
    toast(t('facturation.deja_entierement_payee'), 'info');
    return;
  }
  state.factures = state.factures.filter(f => f.id !== facture.id).concat(facture);
  openPayFacture(facture.id, fmt(facture.reste));
};

// Reçu de réservation (aperçu + impression) — distinct de la facture officielle : imprimable
// dès la prise de réservation, mais son montant ne compte pas encore dans le CA (voir
// facturerReservation, qui génère la vraie facture datée du jour J).
window.apercuReservation = (id) => {
  const r = state.reservations.find(x => x.id === id);
  if (!r) return;

  document.getElementById('apercu-modal-title').textContent = t('modal.apercu_resa_title');
  state.printTitle = t('print.resa_titre_defaut');

  const logoUrl = window.location.origin + '/logo-cookafrica.png';
  const nomClient = `${r.prenom || ''} ${r.nom}`.trim();

  document.getElementById('facture-print-area').innerHTML = `
    <div class="facture-print">
      <div class="facture-print-header">
        <img src="${logoUrl}" alt="Cook Africa" style="height:72px;margin-bottom:6px;display:block;margin-left:auto;margin-right:auto"
             onerror="this.style.display='none'">
        <p style="margin-top:4px;font-size:.9rem"><strong>${t('print.resa_titre')}${r.numero ? ' N° ' + r.numero : ''}</strong></p>
        <p style="font-size:.78rem;color:var(--gray)">${t('print.emis_le', { date: fmtDateOnly(r.dateReservation) })}</p>
        <p style="font-size:.78rem"><strong>${t('print.evenement_label')}</strong> ${escapeHtml(r.nomEvenement)}</p>
        ${r.salle ? `<p style="font-size:.78rem"><strong>${t('print.salle_label')}</strong> ${escapeHtml(r.salle)}</p>` : ''}
        <p style="font-size:.78rem">${t('print.client_label')} <strong>${escapeHtml(nomClient)}</strong></p>
        ${r.contact ? `<p style="font-size:.78rem">${escapeHtml(r.contact)}</p>` : ''}
        ${r.email ? `<p style="font-size:.78rem">${escapeHtml(r.email)}</p>` : ''}
      </div>
      <table class="facture-items">
        <thead><tr><th>${t('print.th_description')}</th><th style="text-align:right">${t('print.th_montant')}</th></tr></thead>
        <tbody>
          <tr>
            <td>${r.menu ? escapeHtml(r.menu) : t('print.prestation_evenementielle')}</td>
            <td style="text-align:right"><strong>${fmt(r.montantGlobal)}</strong></td>
          </tr>
        </tbody>
      </table>
      <table class="facture-totaux">
        <tr><td>${t('print.montant_global')}</td><td>${fmt(r.montantGlobal)}</td></tr>
        <tr><td>${t('print.avance_versee')}</td><td>${fmt(r.avance)}</td></tr>
        <tr class="facture-total-final">
          <td><strong>${t('print.reste_jourj')}</strong></td>
          <td><strong>${fmt(r.reste)}</strong></td>
        </tr>
      </table>
      <div style="margin-top:14px;padding-top:10px;border-top:1px dashed var(--border);font-size:.78rem;color:var(--gray)">
        <p style="text-align:center"><strong>${t('print.jourj_label')} ${fmtDateOnly(r.dateEvenement)}</strong></p>
        <p style="margin-top:6px;text-align:center;font-style:italic">
          ${t('print.resa_note1')}<br>
          <strong>${t('print.resa_note2')}</strong><br>
          ${t('print.resa_note3')}
        </p>
        <p style="font-size:.7rem;text-align:center;margin-top:8px">${t('print.tagline')}</p>
      </div>
    </div>`;

  openModal('apercu-facture');
};

// ─── STOCKS ────────────────────────────────────────────

function initStockSubtabs() {
  document.querySelectorAll('.stock-subtab').forEach(btn => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.stock-subtab').forEach(b => b.classList.remove('active'));
      document.querySelectorAll('.stock-subtab-content').forEach(c => c.classList.add('hidden'));
      btn.classList.add('active');
      document.getElementById(`stock-subtab-${btn.dataset.subtab}`).classList.remove('hidden');
    });
  });
}

async function loadStocksPlats() {
  const dateInput = document.getElementById('plats-date');
  if (!dateInput.value) dateInput.value = new Date().toISOString().split('T')[0];
  const date = dateInput.value;

  const tbody = document.getElementById('plats-jour-tbody');
  tbody.innerHTML = '<tr><td colspan="5" style="text-align:center;padding:24px;color:var(--gray)"><i class="fas fa-spinner fa-spin"></i> Chargement…</td></tr>';

  const [menu, platStocks] = await Promise.all([
    state.menu.length ? Promise.resolve(state.menu) : api('/api/menu'),
    api(`/api/stocks/plats?date=${date}`),
  ]);

  if (!menu) {
    tbody.innerHTML = '<tr><td colspan="5" style="text-align:center;padding:24px;color:var(--danger)"><i class="fas fa-exclamation-triangle"></i> Impossible de charger le menu.</td></tr>';
    toast(t('menu.chargement_erreur'), 'error');
    return;
  }
  if (state.menu.length === 0) state.menu = menu;

  const platsMap = {};
  (platStocks || []).forEach(p => { platsMap[p.menuItemId] = p; });

  const dishes = menu.filter(m => m.disponible !== false);

  if (dishes.length === 0) {
    tbody.innerHTML = '<tr><td colspan="5" style="text-align:center;padding:24px;color:var(--gray)">Aucun plat au menu</td></tr>';
    return;
  }

  tbody.innerHTML = dishes.map(m => {
    const ps = platsMap[m.id];
    const isFromPrev = !!ps?.fromPreviousDate;
    const isBoisson  = m.categorie === 'Boissons';
    const prepare  = ps ? ps.quantitePrepare  : 0;
    // Pour un jour sans données : Boissons reportent leur quantiteRestante, autres partent à 0
    const restante = (ps && !isFromPrev) ? ps.quantiteRestante : prepare;
    const pct = prepare > 0 ? Math.round((restante / prepare) * 100) : 0;
    const etatColor = isFromPrev && prepare > 0 ? 'var(--gray)'
      : restante === 0 && prepare > 0 ? 'var(--danger)'
      : restante <= prepare * 0.3 ? 'var(--warning)'
      : 'var(--success)';
    const etatLabel = isFromPrev && prepare > 0 ? t('stocks.etat_report')
      : restante === 0 && prepare > 0 ? t('stocks.etat_epuise')
      : restante <= prepare * 0.3 && prepare > 0 ? t('stocks.etat_presque_fini')
      : prepare === 0 ? '—' : t('stocks.etat_disponible');
    return `
    <tr${isFromPrev ? ' style="opacity:.85"' : ''}>
      <td data-label="${t('stocks.th_plat')}"><strong>${m.nom}</strong></td>
      <td data-label="${t('stocks.th_categorie')}" style="color:var(--gray);font-size:.82rem">${m.categorie}</td>
      <td data-label="${t('stocks.dl_prepare')}">
        <input type="number" min="0" class="plats-qty-input" id="plat-qty-${m.id}"
          value="${prepare}" data-menu-id="${m.id}" data-nom="${m.nom}" data-categorie="${m.categorie}"
          data-has-existing="${ps && !isFromPrev ? '1' : ''}">
      </td>
      <td data-label="${t('stocks.dl_restant')}"><strong style="color:${etatColor}">${prepare > 0 ? (isFromPrev ? prepare : restante) : '—'}</strong>${prepare > 0 && !isFromPrev ? ` <small style="color:var(--gray)">(${pct}%)</small>` : ''}</td>
      <td data-label="${t('stocks.th_etat')}"><span style="color:${etatColor};font-weight:600">${etatLabel}</span></td>
    </tr>`;
  }).join('');

  // Bannière d'alerte pour les stocks épuisés du jour (uniquement les données du jour)
  const epuises = (platStocks || []).filter(p => !p.fromPreviousDate && p.quantiteRestante === 0 && p.quantitePrepare > 0);
  const banner = document.getElementById('plats-alert-banner');
  if (banner) {
    if (epuises.length > 0) {
      banner.style.display = '';
      banner.innerHTML = `<i class="fas fa-exclamation-circle"></i> ${t('stocks.epuise_label')} ${epuises.map(p => `<strong>${p.nom}</strong>`).join(', ')}`;
    } else {
      banner.style.display = 'none';
    }
  }
}

async function saveStocksPlats() {
  const date = document.getElementById('plats-date').value;
  const inputs = document.querySelectorAll('.plats-qty-input');
  const plats = [];
  inputs.forEach(inp => {
    const qty = parseInt(inp.value, 10);
    const isBoisson = inp.dataset.categorie === 'Boissons';
    const hasExisting = inp.dataset.hasExisting === '1';
    // Sauvegarder si qty > 0, ou si Boisson avec données existantes (permet d'enregistrer "épuisé" = 0)
    if (!isNaN(qty) && (qty > 0 || (isBoisson && hasExisting))) {
      plats.push({
        menuItemId: inp.dataset.menuId,
        nom: inp.dataset.nom,
        categorie: inp.dataset.categorie,
        quantitePrepare: qty,
      });
    }
  });

  if (plats.length === 0) { toast(t('stocks.aucune_donnee_save'), 'warning'); return; }
  showLoader();
  const res = await api('/api/stocks/plats', { method: 'POST', body: JSON.stringify({ plats, date }) });
  hideLoader();
  if (res?.message) {
    toast(res.message, 'success');
    loadStocksPlats();
  } else {
    toast(res?.error || t('common.error'), 'error');
  }
}

async function loadStocks() {
  loadStocksPlats();
}

window.editStock = (id) => {
  const s = state.stocks.find(x => x.id === id);
  if (!s) return;
  document.getElementById('modal-stock-title').textContent = t('stocks.modifier_titre');
  document.getElementById('stock-id').value       = s.id;
  document.getElementById('stock-nom').value      = s.nom;
  document.getElementById('stock-categorie').value= s.categorie;
  document.getElementById('stock-quantite').value = s.quantite;
  document.getElementById('stock-minimum').value  = s.minimum;
  document.getElementById('stock-unite').value    = s.unite;
  openModal('stock');
};

function openNewStock() {
  document.getElementById('modal-stock-title').textContent = t('stocks.nouveau_titre');
  document.getElementById('form-stock').reset();
  document.getElementById('stock-id').value    = '';
  document.getElementById('stock-unite').value = 'kg';
  openModal('stock');
}

async function saveStock() {
  const id = document.getElementById('stock-id').value;
  const body = {
    nom:       document.getElementById('stock-nom').value.trim(),
    categorie: document.getElementById('stock-categorie').value,
    quantite:  Number(document.getElementById('stock-quantite').value),
    minimum:   Number(document.getElementById('stock-minimum').value),
    unite:     document.getElementById('stock-unite').value.trim(),
  };
  if (!body.nom) { toast(t('stocks.nom_requis'), 'warning'); return; }

  showLoader();
  const res = id
    ? await api(`/api/stocks/${id}`, { method: 'PUT',  body: JSON.stringify(body) })
    : await api('/api/stocks',        { method: 'POST', body: JSON.stringify(body) });
  hideLoader();

  if (res?.id || res?.nom) {
    toast(id ? t('stocks.maj') : t('stocks.ajoute'), 'success');
    closeModal('stock');
    loadStocks();
  } else {
    toast(res?.error || t('common.error'), 'error');
  }
}

async function seedStocks() {
  if (!(await confirmDialog(t('stocks.init_confirm')))) return;
  showLoader();
  const res = await api('/api/stocks/seed', { method: 'POST', body: '{}' });
  hideLoader();
  if (res?.message) { toast(res.message, 'success'); loadStocks(); }
  else toast(res?.error || t('common.error'), 'error');
}

// ─── RAPPORTS ──────────────────────────────────────────

async function loadRapport() {
  const debut = document.getElementById('rapp-start').value;
  const fin   = document.getElementById('rapp-end').value;
  let url = '/api/stats/rapport?';
  if (debut) url += `debut=${debut}&`;
  if (fin)   url += `fin=${fin}`;

  // Le bilan exige une période bornée (voir /api/stats/bilan) ; sans dates, seul le
  // rapport historique est affiché.
  const avecBilan = debut && fin && debut <= fin;
  showLoader();
  const [data, bilan] = await Promise.all([
    api(url),
    avecBilan ? api(`/api/stats/bilan?debut=${debut}&fin=${fin}`) : null,
  ]);
  hideLoader();
  if (!data) return;
  state.rapportData = { data, debut, fin };

  if (bilan && bilan.entrees !== undefined) {
    renderBilan(bilan);
  } else {
    state.bilan = null;
    document.getElementById('bilan-tbody').innerHTML =
      `<tr><td colspan="6" style="text-align:center;color:var(--gray);padding:20px">${t('bilan.periode_requise')}</td></tr>`;
  }
  if (data.modeConsommation) renderModeStats(data.modeConsommation);
  renderBoissonsParType(data.boissonsParType);

  document.getElementById('rapp-nombre').textContent = data.nombre ?? '—';
  document.getElementById('rapp-ca').textContent     = fmt(data.total);
  document.getElementById('rapp-commandes-ligne').textContent = data.commandesEnLigne ?? '—';
  // Sur place / à emporter : toutes les commandes FACTURÉES de la période (même règle que la
  // page Facturation), pas seulement le canal en ligne.
  document.getElementById('rapp-par-mode-conso').innerHTML = `
    <li style="font-size:.75rem;color:var(--gray)"><span>${t('rapports.mode_factures_hint')}</span></li>
    <li><span><i class="fas fa-utensils"></i> ${t('rapports.mode_sur_place')}</span><strong>${data.commandesSurPlace ?? 0}</strong></li>
    <li><span><i class="fas fa-shopping-bag"></i> ${t('rapports.mode_a_emporter')}</span><strong>${data.commandesAEmporter ?? 0}</strong></li>
    <li><span><i class="fas fa-drumstick-bite"></i> ${t('rapports.plats_a_emporter')}</span><strong>${data.platsAEmporter ?? 0}</strong></li>
  `;

  // Quantité vendue par catégorie : sélecteur peuplé depuis les catégories réellement
  // vendues sur la période (Boissons, Accompagnement, Plats, Buffet, Sauce…), rien n'est
  // codé en dur — on garde la catégorie choisie d'une génération à l'autre si possible.
  const qteParCat = data.qteParCategorie || {};
  const catSelect = document.getElementById('rapp-cat-select');
  const catQteEl  = document.getElementById('rapp-cat-qte');
  const cats = Object.keys(qteParCat).sort((a, b) => a.localeCompare(b, 'fr'));
  const previousChoice = catSelect.value;

  if (cats.length === 0) {
    catSelect.innerHTML = `<option value="">${t('rapports.aucune_donnee')}</option>`;
    catQteEl.textContent = '—';
  } else {
    catSelect.innerHTML = cats.map(c => `<option value="${escapeHtml(c)}">${escapeHtml(c)}</option>`).join('');
    catSelect.value = cats.includes(previousChoice) ? previousChoice : cats[0];
    catQteEl.textContent = qteParCat[catSelect.value] ?? 0;
    catSelect.onchange = () => { catQteEl.textContent = qteParCat[catSelect.value] ?? 0; };
  }

  // Par statut
  document.getElementById('rapp-par-statut').innerHTML = `
    <li><span>${t('rapports.payees')}</span><strong>${data.parStatut?.payee || 0}</strong></li>
    <li><span>${t('rapports.partielles')}</span><strong>${data.parStatut?.partielle || 0}</strong></li>
    <li><span>${t('rapports.ticket_moyen')}</span><strong>${fmt(data.moyenne)}</strong></li>
  `;

  // Par mode de paiement
  const parMode = data.parMode || {};
  document.getElementById('rapp-par-mode').innerHTML =
    Object.entries(parMode).map(([mode, total]) =>
      `<li><span>${mode}</span><strong>${fmt(total)}</strong></li>`
    ).join('') || `<li><span>${t('rapports.aucune_donnee')}</span></li>`;

  // Plats & boissons vendus (quantités)
  document.getElementById('rapp-total-plats-qte').textContent    = data.totalPlatsQte ?? '—';
  document.getElementById('rapp-total-boissons-qte').textContent = data.totalBoissonsQte ?? '—';

  // Top plats / Top boissons — article précis, quantité vendue et CA généré
  const renderTop = (items) => (items || []).map(p =>
    `<li><span>${escapeHtml(p.nom)}</span><strong>${t('rapports.top_vendus_montant', { quantite: p.quantite, total: fmt(p.total) })}</strong></li>`
  ).join('') || `<li><span>${t('rapports.aucune_donnee')}</span></li>`;

  document.getElementById('rapp-top-plats').innerHTML    = renderTop(data.topPlats);
  document.getElementById('rapp-top-boissons').innerHTML = renderTop(data.topBoissons);

  // Par catégorie
  const parCat = data.parCategorie || {};
  document.getElementById('rapp-par-categorie').innerHTML =
    Object.entries(parCat).sort((a, b) => b[1] - a[1]).map(([cat, total]) =>
      `<li><span>${cat}</span><strong>${fmt(total)}</strong></li>`
    ).join('') || `<li><span>${t('rapports.aucune_donnee')}</span></li>`;

  // Détail complet des ventes par article, toutes catégories — pas seulement un top 5.
  const ventesTbody = document.getElementById('rapport-ventes-tbody');
  if (!data.ventesDetail || data.ventesDetail.length === 0) {
    ventesTbody.innerHTML = `<tr><td colspan="4" style="text-align:center;padding:20px;color:var(--gray)">${t('rapports.aucune_vente')}</td></tr>`;
  } else {
    ventesTbody.innerHTML = data.ventesDetail.map(v => `
      <tr>
        <td data-label="${t('rapports.th_article')}"><strong>${escapeHtml(v.nom)}</strong></td>
        <td data-label="${t('stocks.th_categorie')}" style="font-size:.82rem;color:var(--gray)">${escapeHtml(v.categorie)}</td>
        <td data-label="${t('rapports.th_qte_vendue')}">${v.quantite}</td>
        <td data-label="${t('rapports.th_ca_genere')}"><strong>${fmt(v.total)}</strong></td>
      </tr>`).join('');
  }

  // Tableau détail
  const tbody = document.getElementById('rapport-factures-tbody');
  if (!data.factures || data.factures.length === 0) {
    tbody.innerHTML = `<tr><td colspan="7" style="text-align:center;padding:20px;color:var(--gray)">${t('rapports.aucune_facture')}</td></tr>`;
    return;
  }
  tbody.innerHTML = data.factures.map(f => `
    <tr>
      <td data-label="${t('common.num')}"><strong>${f.numero}</strong></td>
      <td data-label="${t('common.date')}" style="font-size:.8rem">${fmtDateOnly(f.date)}</td>
      <td data-label="${t('facturation.th_commande')}" style="font-size:.82rem;color:var(--gray)">${f.commandeNumero || '—'}</td>
      <td data-label="${t('commandes.th_articles')}" style="font-size:.82rem">${(f.items || []).length} article(s)</td>
      <td data-label="${t('commandes.th_total')}"><strong>${fmt(f.total)}</strong></td>
      <td data-label="${t('facturation.dl_paiement')}" style="font-size:.82rem;color:var(--gray)">${f.modePaiement || '—'}</td>
      <td data-label="${t('common.status')}">${badgeStatus(f.statut)}</td>
    </tr>`).join('');
}

// Types ayant au moins une vente sur la période, dans l'ordre fixe (eau, jus, soda…).
const typesVendus = (bpt) => (bpt?.types || []).filter(ty => ty.quantite > 0);

// Boissons par type : un tableau des totaux de la période (avec les boissons de chaque type),
// puis un tableau jour par jour avec une colonne de quantités par type vendu.
function renderBoissonsParType(bpt) {
  const tbody = document.getElementById('boissons-types-tbody');
  const tableJours = document.getElementById('boissons-jours-table');
  const types = typesVendus(bpt);
  if (!types.length) {
    const vide = `<tr><td colspan="5" style="text-align:center;color:var(--gray);padding:20px">${t('boissons.aucune')}</td></tr>`;
    tbody.innerHTML = vide;
    tableJours.innerHTML = `<tbody>${vide}</tbody>`;
    return;
  }

  const totalMontant = bpt.totaux.total || 0;
  const pct = (v) => (totalMontant ? Math.round(v * 100 / totalMontant) : 0);
  tbody.innerHTML = types.map(ty => `
    <tr>
      <td data-label="${t('boissons.th_type')}"><strong>${escapeHtml(labelTypeBoisson(ty.type))}</strong></td>
      <td data-label="${t('boissons.th_qte')}">${ty.quantite}</td>
      <td data-label="${t('boissons.th_montant')}"><strong>${fmt(ty.total)}</strong></td>
      <td data-label="${t('boissons.th_part')}">${pct(ty.total)} %</td>
      <td data-label="${t('boissons.th_articles')}" style="font-size:.8rem;color:var(--gray)">${
        ty.articles.map(a => `${escapeHtml(a.nom)} ×${a.quantite}`).join(', ')}</td>
    </tr>`).join('') + `
    <tr style="font-weight:700">
      <td data-label="${t('boissons.th_type')}">${t('boissons.total')}</td>
      <td data-label="${t('boissons.th_qte')}">${bpt.totaux.quantite}</td>
      <td data-label="${t('boissons.th_montant')}">${fmt(totalMontant)}</td>
      <td data-label="${t('boissons.th_part')}">100 %</td><td></td>
    </tr>`;

  const jours = bpt.parJour || [];
  const qte = (j, type) => j.parType[type]?.quantite || '';
  tableJours.innerHTML = `
    <thead><tr><th>${t('common.date')}</th>${types.map(ty => `<th>${escapeHtml(labelTypeBoisson(ty.type))}</th>`).join('')}
      <th>${t('boissons.total')}</th><th>${t('boissons.th_montant_jour')}</th></tr></thead>
    <tbody>${jours.map(j => `<tr${j.quantite ? '' : ' style="color:var(--gray)"'}>
      <td data-label="${t('common.date')}">${fmtDateOnly(j.date)}</td>
      ${types.map(ty => `<td data-label="${escapeHtml(labelTypeBoisson(ty.type))}">${qte(j, ty.type)}</td>`).join('')}
      <td data-label="${t('boissons.total')}"><strong>${j.quantite || ''}</strong></td>
      <td data-label="${t('boissons.th_montant_jour')}">${j.total ? fmt(j.total) : ''}</td></tr>`).join('')}</tbody>
    <tfoot><tr style="font-weight:700"><td>${t('export.total')}</td>${types.map(ty => `<td>${ty.quantite}</td>`).join('')}
      <td>${bpt.totaux.quantite}</td><td>${fmt(totalMontant)}</td></tr></tfoot>`;
}

// Export complet de la période affichée, en un seul fichier ouvrable dans Excel : bilan
// (entrées − dépenses), sur place / à emporter, bilan par jour, dépenses (liste et par
// catégorie), détail par article, puis les factures. Les montants sont des nombres bruts
// (sans séparateur ni devise) pour qu'Excel puisse les additionner.
async function exportCSV() {
  const r = state.rapportData;
  if (!r?.data) { toast(t('rapports.generer_dabord'), 'warning'); return; }
  const { data, debut, fin } = r;
  const b = debut && fin ? state.bilan : null;

  let depenses = [];
  if (b) {
    showLoader();
    const res = await api(`/api/depenses?debut=${debut}&fin=${fin}`);
    hideLoader();
    depenses = res?.depenses || [];
  }

  const devise = SITE.currency.label;
  const libMode = (m) => t(m === 'sur-place' ? 'mode.sur_place' : m === 'a-emporter' ? 'mode.a_emporter' : 'mode.non_classe');
  const rows = [];
  const section = (titre) => { if (rows.length) rows.push([]); rows.push([titre.toUpperCase()]); };

  section(t('export.titre'));
  rows.push([t('export.periode'), debut && fin ? t('depenses.du_au', { debut: fmtDateOnly(debut), fin: fmtDateOnly(fin) }) : t('export.toute_periode')]);
  rows.push([t('export.genere_le'), new Date().toLocaleString()]);

  if (b) {
    section(t('bilan.titre'));
    rows.push([`${t('bilan.entrees')} (${devise})`, b.entrees]);
    rows.push([`${t('bilan.depenses')} (${devise})`, b.depenses]);
    rows.push([`${t('bilan.resultat')} (${devise})`, b.resultat]);
    rows.push([`${t('export.non_encaisse')} (${devise})`, b.nonEncaisse]);
    rows.push([t('export.nb_factures_payees'), b.nbVentes]);
    rows.push([t('export.nb_depenses'), b.nbDepenses]);
  }

  // Bilan : ventes payées seulement ; sans bilan (pas de période), le rapport (toutes factures).
  const mc = b || data.modeConsommation;
  if (mc?.parMode) {
    section(`${t('modestats.titre')}${b ? ` — ${t('export.factures_payees')}` : ''}`);
    rows.push(['', t('mode.sur_place'), t('mode.a_emporter'), t('mode.non_classe')]);
    const ligne = (label, cle) => rows.push([label, ...['sur-place', 'a-emporter', 'non-classe'].map(m => mc.parMode[m]?.[cle] ?? 0)]);
    ligne(`${t('modestats.ca')} (${devise})`, 'ca');
    ligne(t('modestats.commandes'), 'commandes');
    ligne(t('modestats.supplements'), 'supplements');
    ligne(t('modestats.plats'), 'platsQte');
    ligne(t('modestats.boissons'), 'boissonsQte');
    ligne(t('modestats.dont_estimees'), 'commandesEstimees');
  }

  if (mc?.comptesParJour?.length) {
    const jours = mc.comptesParJour;
    section(`${t('modestats.titre')} — ${t('modestats.par_jour')}`);
    rows.push([t('common.date'), t('mode.sur_place'), t('modestats.cmd_emportees'), t('rapports.plats_a_emporter'),
      t('modestats.supp_emportes'), t('mode.non_classe')]);
    const vals = (j) => [j['sur-place'].commandes, j['a-emporter'].commandes, j['a-emporter'].plats,
      j['a-emporter'].supplements, j['non-classe'].commandes];
    jours.forEach(j => rows.push([j.date, ...vals(j)]));
    rows.push([t('export.total'), ...vals(jours[0]).map((_, i) => jours.reduce((s, j) => s + vals(j)[i], 0))]);
  }

  if (b?.parJour?.length) {
    section(`${t('bilan.titre')} — ${t('bilan.par_jour')}`);
    rows.push([t('common.date'), `${t('bilan.entrees')} (${devise})`, t('mode.sur_place'), t('mode.a_emporter'),
      t('mode.non_classe'), `${t('bilan.depenses')} (${devise})`, `${t('bilan.resultat')} (${devise})`]);
    b.parJour.forEach(j => rows.push([j.date, j.entrees, j['sur-place'], j['a-emporter'], j['non-classe'], j.depenses, j.resultat]));
    rows.push([t('export.total'), b.entrees,
      ...['sur-place', 'a-emporter', 'non-classe'].map(m => b.parJour.reduce((s, j) => s + j[m], 0)), b.depenses, b.resultat]);
  }

  if (b) {
    section(`${t('nav.depenses')} — ${t('depenses.par_categorie')}`);
    rows.push([t('depenses.th_categorie'), `${t('depenses.th_montant')} (${devise})`]);
    Object.entries(b.depensesParCategorie || {}).sort((x, y) => y[1] - x[1])
      .forEach(([cat, montant]) => rows.push([labelCategorieDepense(cat), montant]));
    rows.push([t('export.total'), b.depenses]);

    section(`${t('nav.depenses')} — ${t('export.liste')}`);
    rows.push([t('common.date'), t('depenses.th_libelle'), t('depenses.th_categorie'), `${t('depenses.th_montant')} (${devise})`,
      t('depenses.th_paiement'), t('depenses.champ_note'), t('depenses.th_auteur')]);
    if (!depenses.length) rows.push([t('depenses.aucune')]);
    [...depenses].sort((x, y) => x.date.localeCompare(y.date)).forEach(d => rows.push([
      d.date, d.libelle, labelCategorieDepense(d.categorie), d.montant, labelModePaiement(d.modePaiement), d.note || '',
      d.createdByNom || d.createdBy || '',
    ]));
  }

  if (mc?.detailArticles?.length) {
    section(`${t('modestats.detail_articles')} — ${t('modestats.titre')}`);
    rows.push([t('rapports.th_article'), t('stocks.th_categorie'), t('modestats.th_qte_sur_place'), t('modestats.th_ca_sur_place'),
      t('modestats.th_qte_a_emporter'), t('modestats.th_ca_a_emporter')]);
    mc.detailArticles.forEach(a => rows.push([a.nom, a.categorie,
      a['sur-place'].quantite, a['sur-place'].total, a['a-emporter'].quantite, a['a-emporter'].total]));
  }

  const bpt = data.boissonsParType;
  const typesB = typesVendus(bpt);
  if (typesB.length) {
    section(t('boissons.titre'));
    rows.push([t('boissons.th_type'), t('boissons.th_qte'), `${t('boissons.th_montant')} (${devise})`]);
    typesB.forEach(ty => rows.push([labelTypeBoisson(ty.type), ty.quantite, ty.total]));
    rows.push([t('boissons.total'), bpt.totaux.quantite, bpt.totaux.total]);

    section(`${t('boissons.titre')} — ${t('boissons.th_articles')}`);
    rows.push([t('boissons.th_type'), t('rapports.th_article'), t('boissons.th_qte'), `${t('boissons.th_montant')} (${devise})`]);
    typesB.forEach(ty => ty.articles.forEach(a => rows.push([labelTypeBoisson(ty.type), a.nom, a.quantite, a.total])));

    section(`${t('boissons.titre')} — ${t('boissons.par_jour')}`);
    rows.push([t('common.date'), ...typesB.map(ty => labelTypeBoisson(ty.type)), t('boissons.total'), `${t('boissons.th_montant_jour')} (${devise})`]);
    (bpt.parJour || []).forEach(j => rows.push([j.date, ...typesB.map(ty => j.parType[ty.type]?.quantite || 0), j.quantite, j.total]));
    rows.push([t('export.total'), ...typesB.map(ty => ty.quantite), bpt.totaux.quantite, bpt.totaux.total]);
  }

  section(t('export.factures'));
  rows.push([
    t('rapports.csv_numero_facture'), t('rapports.csv_date'), t('rapports.csv_commande'), t('rapports.csv_articles'),
    `${t('rapports.csv_total_label')} ${devise}`, t('mode.label'), t('supplement.badge'), t('depenses.th_paiement'), t('rapports.csv_statut'),
  ]);
  (data.factures || []).forEach(f => rows.push([
    f.numero, f.date, f.commandeNumero || '', (f.items || []).reduce((s, i) => s + (i.quantite || 0), 0), f.total || 0,
    libMode(f.modeConsommation), f.supplement ? t('export.oui') : '', f.modePaiement ? labelModePaiement(f.modePaiement) : '', f.statut || '',
  ]));

  const cellule = (v) => typeof v === 'number' ? String(v) : `"${String(v ?? '').replace(/"/g, '""')}"`;
  const csv = rows.map(l => l.map(cellule).join(';')).join('\r\n');
  const blob = new Blob(['﻿' + csv], { type: 'text/csv;charset=utf-8' });
  const url  = URL.createObjectURL(blob);
  const nom  = debut && fin ? `${debut}_${fin}` : today();
  const a    = Object.assign(document.createElement('a'), { href: url, download: `rapport-cookafrica-${nom}.csv` });
  a.click(); URL.revokeObjectURL(url);
}

// Export PDF : rapport A4 structuré (pas un CSV), ouvert dans une fenêtre d'impression où le
// navigateur propose « Enregistrer au format PDF » (ordinateur comme téléphone, sans librairie).
// 1. Recettes (factures payées) par jour, sur place / à emporter ; 2. Dépenses, détail puis par
// catégorie ; 3. Le point : entrées − dépenses = résultat. Mêmes chiffres que le bilan à l'écran.
async function exportPDF() {
  const r = state.rapportData;
  if (!r?.data) { toast(t('rapports.generer_dabord'), 'warning'); return; }
  const { debut, fin } = r;
  const b = debut && fin ? state.bilan : null;
  if (!b) { toast(t('export.pdf_periode_requise'), 'warning'); return; }

  // Fenêtre ouverte tout de suite (avant l'appel réseau) : sinon le navigateur la bloque.
  const w = window.open('', '_blank');
  if (!w) { toast(t('export.pdf_popup_bloquee'), 'warning'); return; }
  w.document.write('<p style="font-family:sans-serif">…</p>');

  showLoader();
  const res = await api(`/api/depenses?debut=${debut}&fin=${fin}`);
  hideLoader();
  const depenses = [...(res?.depenses || [])].sort((x, y) => x.date.localeCompare(y.date));

  const e = escapeHtml;
  const n = (v) => Number(v || 0).toLocaleString(SITE.currency.locale);
  const devise = SITE.currency.label;
  const periode = t('depenses.du_au', { debut: fmtDateOnly(debut), fin: fmtDateOnly(fin) });
  const jours = (b.parJour || []).filter(j => j.entrees);
  const somme = (cle) => jours.reduce((s, j) => s + (j[cle] || 0), 0);
  const aNonClasse = somme('non-classe') > 0;
  const parCat = Object.entries(b.depensesParCategorie || {}).sort((x, y) => y[1] - x[1]);
  const mc = b.parMode || {};
  const resultatPositif = (b.resultat || 0) >= 0;
  const colNC = (v) => (aNonClasse ? `<td class="n">${v}</td>` : '');

  // Emportés du jour (commandes / plats, factures payées) à côté des montants de chaque jour.
  const comptes = new Map((b.comptesParJour || []).map(c => [c.date, c['a-emporter']]));
  const emp = (date, cle) => comptes.get(date)?.[cle] || 0;
  const totalEmp = (cle) => jours.reduce((s, j) => s + emp(j.date, cle), 0);
  const recettes = `
    <h2>1. ${e(t('export.pdf_recettes'))}</h2>
    <table>
      <thead><tr><th>${e(t('common.date'))}</th><th class="n">${e(t('mode.sur_place'))}</th><th class="n">${e(t('mode.a_emporter'))}</th>
        ${aNonClasse ? `<th class="n">${e(t('mode.non_classe'))}</th>` : ''}<th class="n">${e(t('bilan.entrees'))}</th>
        <th class="n">${e(t('modestats.cmd_emportees'))}</th><th class="n">${e(t('rapports.plats_a_emporter'))}</th></tr></thead>
      <tbody>${jours.map(j => `<tr><td>${e(fmtDateOnly(j.date))}</td><td class="n">${n(j['sur-place'])}</td>
        <td class="n">${n(j['a-emporter'])}</td>${colNC(n(j['non-classe']))}<td class="n"><b>${n(j.entrees)}</b></td>
        <td class="n">${n(emp(j.date, 'commandes'))}</td><td class="n">${n(emp(j.date, 'plats'))}</td></tr>`).join('')
        || `<tr><td colspan="7" class="vide">${e(t('export.pdf_aucune_recette'))}</td></tr>`}</tbody>
      <tfoot><tr><td>${e(t('export.total'))}</td><td class="n">${n(somme('sur-place'))}</td><td class="n">${n(somme('a-emporter'))}</td>
        ${colNC(n(somme('non-classe')))}<td class="n">${n(b.entrees)}</td>
        <td class="n">${n(totalEmp('commandes'))}</td><td class="n">${n(totalEmp('plats'))}</td></tr></tfoot>
    </table>
    <p class="note">${e(t('export.nb_factures_payees'))} : ${n(b.nbVentes)}${b.nonEncaisse ? ` · ${e(t('export.non_encaisse'))} : ${n(b.nonEncaisse)} ${e(devise)}` : ''}</p>`;

  const lignesDep = `
    <h2>2. ${e(t('nav.depenses'))}</h2>
    <table>
      <thead><tr><th>${e(t('common.date'))}</th><th>${e(t('depenses.th_libelle'))}</th><th>${e(t('depenses.th_categorie'))}</th>
        <th>${e(t('depenses.th_paiement'))}</th><th class="n">${e(t('depenses.th_montant'))}</th></tr></thead>
      <tbody>${depenses.map(d => `<tr><td>${e(fmtDateOnly(d.date))}</td><td>${e(d.libelle)}</td><td>${e(labelCategorieDepense(d.categorie))}</td>
        <td>${e(labelModePaiement(d.modePaiement))}</td><td class="n">${n(d.montant)}</td></tr>`).join('')
        || `<tr><td colspan="5" class="vide">${e(t('depenses.aucune'))}</td></tr>`}</tbody>
      <tfoot><tr><td colspan="4">${e(t('export.total'))}</td><td class="n">${n(b.depenses)}</td></tr></tfoot>
    </table>
    <h3>${e(t('depenses.par_categorie'))}</h3>
    <table class="etroit">
      <tbody>${parCat.map(([cat, m]) => `<tr><td>${e(labelCategorieDepense(cat))}</td><td class="n">${n(m)}</td>
        <td class="n pct">${b.depenses ? Math.round(m * 100 / b.depenses) : 0} %</td></tr>`).join('')
        || `<tr><td colspan="3" class="vide">${e(t('depenses.aucune'))}</td></tr>`}</tbody>
      <tfoot><tr><td>${e(t('export.total'))}</td><td class="n">${n(b.depenses)}</td><td></td></tr></tfoot>
    </table>`;

  const point = `
    <h2>3. ${e(t('export.pdf_le_point'))}</h2>
    <table class="etroit point">
      <tbody>
        <tr><td>${e(t('bilan.entrees'))} (${e(t('export.factures_payees'))})</td><td class="n">${n(b.entrees)}</td></tr>
        <tr><td>− ${e(t('bilan.depenses'))}</td><td class="n">${n(b.depenses)}</td></tr>
      </tbody>
      <tfoot><tr class="${resultatPositif ? 'pos' : 'neg'}"><td>= ${e(t('bilan.resultat'))} (${e(t(resultatPositif ? 'export.pdf_benefice' : 'export.pdf_perte'))})</td>
        <td class="n">${n(b.resultat)} ${e(devise)}</td></tr></tfoot>
    </table>
    <table class="etroit">
      <thead><tr><th></th><th class="n">${e(t('mode.sur_place'))}</th><th class="n">${e(t('mode.a_emporter'))}</th></tr></thead>
      <tbody>
        <tr><td>${e(t('modestats.ca'))}</td><td class="n">${n(mc['sur-place']?.ca)}</td><td class="n">${n(mc['a-emporter']?.ca)}</td></tr>
        <tr><td>${e(t('modestats.commandes'))}</td><td class="n">${n(mc['sur-place']?.commandes)}</td><td class="n">${n(mc['a-emporter']?.commandes)}</td></tr>
      </tbody>
    </table>
    <p class="note">${e(t('export.nb_depenses'))} : ${n(b.nbDepenses)}</p>`;

  const bpt = r.data.boissonsParType;
  const typesB = typesVendus(bpt);
  const boissons = typesB.length ? `
    <h2>4. ${e(t('boissons.titre'))}</h2>
    <table class="etroit">
      <thead><tr><th>${e(t('boissons.th_type'))}</th><th class="n">${e(t('boissons.th_qte'))}</th><th class="n">${e(t('boissons.th_montant'))}</th></tr></thead>
      <tbody>${typesB.map(ty => `<tr><td>${e(labelTypeBoisson(ty.type))}</td><td class="n">${n(ty.quantite)}</td><td class="n">${n(ty.total)}</td></tr>`).join('')}</tbody>
      <tfoot><tr><td>${e(t('boissons.total'))}</td><td class="n">${n(bpt.totaux.quantite)}</td><td class="n">${n(bpt.totaux.total)}</td></tr></tfoot>
    </table>
    <p class="note">${e(t('boissons.hint'))}</p>` : '';

  w.document.open();
  w.document.write(`<!DOCTYPE html><html><head><meta charset="utf-8"><title>${e(t('export.titre'))} ${e(debut)} – ${e(fin)}</title>
    <style>
      @page { size: A4; margin: 10mm; }
      * { box-sizing: border-box; }
      /* Largeur imprimable A4 (210 − 2×10 mm) aussi à l'écran : la mise en page mesurée avant
         l'impression est celle qui sera imprimée (voir ajusterALaPage). */
      body { font-family: Arial, Helvetica, sans-serif; color: #111; font-size: 10pt; margin: 0 auto; padding: 0; width: 190mm; }
      header { display: flex; justify-content: space-between; align-items: flex-end; gap: 12px; border-bottom: 2px solid #111; padding-bottom: 4px; margin-bottom: 8px; }
      header h1 { font-size: 15pt; margin: 0; }
      header .meta { text-align: right; font-size: 9pt; line-height: 1.4; }
      h2 { font-size: 11.5pt; margin: 10px 0 4px; border-left: 4px solid #111; padding-left: 6px; }
      h3 { font-size: 10pt; margin: 6px 0 3px; }
      table { width: 100%; border-collapse: collapse; margin-bottom: 4px; }
      tr { page-break-inside: avoid; }
      thead { display: table-header-group; }
      th, td { border: 1px solid #999; padding: 2px 5px; text-align: left; vertical-align: top; }
      th { background: #eee; font-size: 9.5pt; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
      tfoot td { font-weight: bold; border-top: 2px solid #111; }
      .n { text-align: right; white-space: nowrap; }
      .pct { color: #555; width: 60px; }
      .vide { text-align: center; color: #666; font-style: italic; }
      .etroit { width: auto; min-width: 60%; }
      .point td { font-size: 10.5pt; }
      .point tfoot td { font-size: 11.5pt; }
      .pos td:last-child { color: #0a6b2d; } .neg td:last-child { color: #b00020; }
      .note { font-size: 9pt; color: #444; margin: 2px 0 0; }
      footer { margin-top: 10px; font-size: 8pt; color: #666; border-top: 1px solid #ccc; padding-top: 3px; }
      @media screen and (max-width: 200mm) { body { width: auto; } }
    </style></head><body>
    <header><div><h1>${e(t('export.titre'))}</h1><div>${e(t('export.pdf_montants_en', { devise }))}</div></div>
      <div class="meta">${e(t('export.periode'))} : <b>${e(periode)}</b><br>${e(t('export.genere_le'))} ${e(new Date().toLocaleString(SITE.currency.locale))}</div></header>
    ${recettes}${lignesDep}${point}${boissons}
    <footer>${e(t('export.pdf_pied'))}</footer>
    </body></html>`);
  w.document.close();
  // Script du rapport bloqué par la CSP de l'app : on ajuste et on déclenche l'impression d'ici.
  setTimeout(() => {
    let pages = 1;
    try { pages = ajusterALaPage(w.document); } catch { /* imprimé à taille normale */ }
    if (pages > 1) toast(t('export.pdf_recto_verso'), 'info');
    try { w.focus(); w.print(); } catch { /* l'utilisateur imprime à la main */ }
  }, 400);
}

// Fait tenir le rapport sur une seule feuille A4 en réduisant tout le contenu (CSS zoom), sans
// descendre sous un seuil lisible. Trop long même réduit (beaucoup de dépenses) : il est réduit pour
// tenir sur 2 pages, à imprimer en recto verso. Renvoie le nombre de pages visé.
function ajusterALaPage(doc) {
  const ZOOM_MIN = 0.65;                 // 10 pt → 6,5 pt : encore lisible
  const MARGE = 0.97;                    // marge de sécurité (arrondis du moteur d'impression)
  const etalon = doc.createElement('div');
  etalon.style.cssText = 'position:absolute;visibility:hidden;height:277mm;width:1px';   // 297 − 2×10 mm
  doc.body.appendChild(etalon);
  const hauteurPage = etalon.getBoundingClientRect().height;
  etalon.remove();
  doc.body.style.width = '190mm';        // largeur imprimée, même sur un petit écran
  const hauteur = doc.body.scrollHeight;
  if (!hauteurPage || hauteur <= hauteurPage * MARGE) return 1;
  for (const pages of [1, 2]) {
    // Sur 2 pages, la coupure (lignes et titres jamais coupés, en-têtes répétés) perd de la place.
    const zoom = (hauteurPage * pages * (pages === 1 ? MARGE : 0.88)) / hauteur;
    if (zoom >= ZOOM_MIN) {
      if (zoom < 1) { doc.body.style.zoom = zoom.toFixed(3); doc.body.style.width = `${(190 / zoom).toFixed(1)}mm`; }
      return pages;
    }
  }
  doc.body.style.zoom = String(ZOOM_MIN);
  doc.body.style.width = `${(190 / ZOOM_MIN).toFixed(1)}mm`;
  return Math.ceil((hauteur * ZOOM_MIN) / hauteurPage);
}

// ─── STOCK BOISSONS (admin) ────────────────────────────
// Tout est saisi à la main, rien n'est déduit de la caisse (décision du 2026-11-17) :
//   entrées (livraisons), sorties du soir (bouteilles vendues dans la journée, casse, offerts),
//   comptage du soir (bouteilles réellement présentes, qui fixe le stock).
// Les boissons sont celles du menu (prix de vente compris). Calcul : server/utils/stockBoissons.js.
const MOTIFS_STOCK = {
  entree: { achat: 'Achat / livraison', correction: 'Correction' },
  sortie: { vente: 'Vendues dans la journée', casse: 'Casse', offert: 'Offert', perte: 'Perte', correction: 'Correction' },
  comptage: { stock: 'Comptage du soir' },
};
const TITRES_STOCK = { entree: 'Entrée de stock', sortie: 'Sorties du soir', comptage: 'Comptage du soir' };
const BADGES_STOCK = {
  entree: ['Entrée', '#dcfce7;color:#166534'], sortie: ['Sortie', '#ffedd5;color:#9a3412'],
  comptage: ['Comptage', '#dbeafe;color:#1e40af'],
};
// Anciennes saisies d'un type abandonné (comptage du frigo, correction de vente) : affichées
// pour mémoire, sans effet sur le stock.
const ANCIEN_TYPE = { reattribution: 'Ancienne correction de vente (sans effet)', comptage: 'Ancien comptage (sans effet)' };
const sbEtat = { etat: null, mouvements: [], menu: [] };

function sbPeriode() {
  const d = document.getElementById('sb-debut');
  const f = document.getElementById('sb-fin');
  if (!d.value) d.value = today();
  if (!f.value || f.value < d.value) f.value = d.value;
  return [d.value, f.value];
}

async function loadStockBoissons() {
  const [debut, fin] = sbPeriode();
  const [etat, mouvements] = await Promise.all([
    api(`/api/stock-boissons/etat?debut=${debut}&fin=${fin}`),
    api(`/api/stock-boissons/mouvements?debut=${debut}&fin=${fin}`),
  ]);
  if (!etat) return;
  sbEtat.etat = etat;
  sbEtat.mouvements = mouvements || [];
  const tt = etat.totaux;
  document.getElementById('sb-valeur').textContent = fmt(tt.valeurStock);
  document.getElementById('sb-bouteilles').textContent = `${tt.bouteillesEnStock} bouteille(s) en stock, au prix de vente du menu`;
  document.getElementById('sb-valeur-achat').textContent = tt.valeurAchat
    ? `Au prix d'achat : ${fmt(tt.valeurAchat)}${tt.sansPrixAchat ? ` (${tt.sansPrixAchat} boisson(s) sans prix d'achat saisi)` : ''}` : '';
  const rouge = 'var(--danger)', vert = 'var(--success, #15803d)';
  document.getElementById('sb-controle').innerHTML = `
    <li><span>Entrées (livraisons)</span><strong>${tt.entrees}</strong></li>
    <li><span>Vendues (saisies le soir)</span><strong>${tt.sortiesVente} · ${fmt(tt.valeurVentes)}</strong></li>
    <li><span>Casse, offerts, pertes</span><strong>${tt.sortiesAutres}</strong></li>
    <li><span title="Différence entre le stock attendu et le stock compté le soir">Écart aux comptages</span><strong style="color:${tt.ecart > 0 ? rouge : vert}">${tt.ecart ? `${tt.ecart > 0 ? `${tt.ecart} manquante(s)` : `${-tt.ecart} en trop`} · ${fmt(Math.abs(tt.valeurEcart))}` : 'Aucun'}</strong></li>
    ${tt.stockNegatif ? `<li><span>Stock négatif (saisie à vérifier)</span><strong style="color:${rouge}">${tt.stockNegatif} boisson(s)</strong></li>` : ''}`;
  renderStockBoissons();
  renderMouvementsStock();
}

function renderStockBoissons() {
  const toutes = document.getElementById('sb-toutes').checked;
  const q = document.getElementById('sb-recherche').value.trim().toLowerCase();
  const lignes = (sbEtat.etat?.lignes || []).filter(l =>
    (toutes || l.stockDebut || l.entrees || l.sortiesVente || l.sortiesAutres || l.stockFin || l.dernierComptage)
    && (!q || l.nom.toLowerCase().includes(q)));
  const ecart = (l) => !l.ecart ? ''
    : `<span style="color:${l.ecart > 0 ? 'var(--danger)' : 'var(--success, #15803d)'}" title="${l.ecart > 0 ? 'Manquantes' : 'En trop'} au comptage du soir">${l.ecart > 0 ? '−' : '+'}${Math.abs(l.ecart)}</span>`;
  const restant = (l) => {
    const titre = l.dernierComptage ? `Compté le ${fmtDateOnly(l.dernierComptage)}` : 'Calculé : pas encore compté';
    return `<strong style="${l.stockFin <= 0 ? 'color:var(--danger)' : ''}" title="${titre}">${l.stockFin}</strong>${l.dernierComptage ? ' <i class="fas fa-clipboard-check" style="color:#1e40af;font-size:.75rem" title="' + titre + '"></i>' : ''}`;
  };
  document.getElementById('sb-tbody').innerHTML = lignes.length ? lignes.map(l => `
    <tr>
      <td data-label="Boisson"><strong>${escapeHtml(l.nom)}</strong></td>
      <td data-label="Prix">${fmt(l.prix)}</td>
      <td data-label="Stock début">${l.stockDebut}</td>
      <td data-label="Entrées">${l.entrees || ''}</td>
      <td data-label="Vendues">${l.sortiesVente || ''}</td>
      <td data-label="Autres sorties">${l.sortiesAutres || ''}</td>
      <td data-label="Écart comptage">${ecart(l)}</td>
      <td data-label="Stock restant">${restant(l)}</td>
      <td data-label="Valeur">${fmt(l.valeurStock)}</td>
    </tr>`).join('')
    : `<tr><td colspan="9" style="text-align:center;color:var(--gray);padding:24px">Aucun mouvement sur cette période. Commencez par une « Entrée de stock » (cochez « Toutes les boissons » pour voir la liste complète).</td></tr>`;
}

function detailMouvement(m) {
  if (m.sens === 'reattribution') return `${m.de.quantite} × ${escapeHtml(m.de.nom)} → ${m.vers.quantite} × ${escapeHtml(m.vers.nom)}`;
  return (m.lignes || []).map(l => `${l.quantite} × ${escapeHtml(l.nom)}`).join('<br>');
}

const typeAbandonne = (m) => !MOTIFS_STOCK[m.sens]?.[m.motif];

function renderMouvementsStock() {
  const tb = document.getElementById('sb-mouvements');
  tb.innerHTML = sbEtat.mouvements.length ? sbEtat.mouvements.map(m => {
    const ancien = typeAbandonne(m);
    const [badge, couleurs] = BADGES_STOCK[m.sens] || [m.sens, '#eee;color:#333'];
    const libelle = ancien ? (ANCIEN_TYPE[m.sens] || 'Ancienne saisie (sans effet)') : MOTIFS_STOCK[m.sens][m.motif];
    const modifie = m.modifieAt ? `<br><small title="Modifiée le ${escapeHtml(new Date(m.modifieAt).toLocaleString('fr-FR'))}">modifiée par ${escapeHtml(m.modifieByNom || m.modifieBy || '')}</small>` : '';
    return `
    <tr style="${ancien ? 'opacity:.55' : ''}">
      <td data-label="Date" style="font-size:.82rem">${fmtDateOnly(m.date)}</td>
      <td data-label="Mouvement"><span class="badge-status" style="background:${couleurs}">${badge}</span> <span style="font-size:.8rem;color:var(--gray)">${escapeHtml(libelle)}</span></td>
      <td data-label="Boissons" style="font-size:.82rem">${detailMouvement(m)}</td>
      <td data-label="Note" style="font-size:.8rem;color:var(--gray)">${escapeHtml(m.note || '')}</td>
      <td data-label="Saisie par" style="font-size:.8rem;color:var(--gray)">${escapeHtml(m.createdByNom || m.createdBy || '')}${modifie}</td>
      <td style="white-space:nowrap">
        ${ancien ? '' : `<button class="btn btn-secondary btn-sm" onclick="modifierMouvementStock('${m.id}')" title="Modifier"><i class="fas fa-pen"></i></button>`}
        <button class="btn btn-danger btn-sm" onclick="supprimerMouvementStock('${m.id}')" title="Supprimer"><i class="fas fa-trash"></i></button>
      </td>
    </tr>`;
  }).join('')
    : `<tr><td colspan="6" style="text-align:center;color:var(--gray);padding:18px">Aucune saisie sur cette période.</td></tr>`;
}

window.supprimerMouvementStock = async (id) => {
  const ok = await confirmDialog('Supprimer cette saisie ? Le stock sera recalculé sans elle.', { danger: true });
  if (!ok) return;
  const r = await api(`/api/stock-boissons/mouvements/${id}`, { method: 'DELETE' });
  if (!r?.message) { toast(r?.error || t('common.error'), 'error'); return; }
  toast('Saisie supprimée', 'success');
  loadStockBoissons();
};

window.modifierMouvementStock = (id) => {
  const m = sbEtat.mouvements.find(x => x.id === id);
  if (m && !typeAbandonne(m)) ouvrirMouvementStock(m.sens, m);
};

// sens : entree | sortie | comptage. `m` : saisie existante à modifier.
async function ouvrirMouvementStock(sens, m = null) {
  const menu = (await api('/api/menu')) || [];
  sbEtat.menu = menu.filter(x => x.categorie === 'Boissons').sort((a, b) => a.nom.localeCompare(b.nom, 'fr'));
  const lignesEtat = new Map((sbEtat.etat?.lignes || []).map(l => [l.menuItemId, l]));
  document.getElementById('sb-sens').value = sens;
  document.getElementById('sb-edit-id').value = m?.id || '';
  document.getElementById('sb-modal-titre').textContent = (m ? 'Modifier : ' : '') + TITRES_STOCK[sens];
  document.getElementById('sb-motif').innerHTML = Object.entries(MOTIFS_STOCK[sens]).map(([k, v]) => `<option value="${k}">${v}</option>`).join('');
  document.getElementById('sb-motif').value = m?.motif || Object.keys(MOTIFS_STOCK[sens])[0];
  document.getElementById('sb-motif-label').style.display = sens === 'comptage' ? 'none' : '';
  document.getElementById('sb-date').value = m?.date || today();
  document.getElementById('sb-date').max = today();
  document.getElementById('sb-note').value = m?.note || '';
  document.getElementById('sb-note').placeholder = {
    entree: 'Fournisseur, n° de bon de livraison…', sortie: 'Service du soir, raison de la casse…', comptage: 'Compté par…',
  }[sens];
  document.getElementById('sb-filtre').value = '';
  document.getElementById('sb-aide').textContent = {
    entree: 'Indiquez le nombre de bouteilles reçues (le prix d\'achat est facultatif). Laissez vide les boissons non concernées.',
    sortie: 'En fin de journée, indiquez le nombre de bouteilles vendues dans la journée (ou cassées, offertes… selon le motif). Elles sont retirées du stock. Rien n\'est repris de la caisse.',
    comptage: 'Comptez les bouteilles réellement présentes ce soir et indiquez-les (0 s\'il n\'en reste plus). Laissez vide les boissons non comptées. Le stock est remis au compté ; un écart avec le stock attendu est affiché.',
  }[sens];

  const deja = new Map((m?.lignes || []).map(l => [l.menuItemId, l]));
  const info = (b) => `en stock : ${lignesEtat.get(b.id)?.stockFin ?? 0}`;
  document.getElementById('sb-lignes').innerHTML = sbEtat.menu.map(b => `
    <div class="sb-ligne" data-nom="${escapeHtml(b.nom.toLowerCase())}" style="display:flex;align-items:center;gap:8px;padding:6px 10px;border-bottom:1px solid var(--border)">
      <span style="flex:1;font-size:.88rem">${escapeHtml(b.nom)}<br><small style="color:var(--gray)">${fmt(b.prix)} · ${info(b)}</small></span>
      <input type="number" min="0" step="1" inputmode="numeric" class="sb-qte" data-id="${b.id}" placeholder="${sens === 'comptage' ? '—' : '0'}" value="${deja.has(b.id) ? deja.get(b.id).quantite : ''}" style="width:72px">
      ${sens === 'entree' ? `<input type="number" min="0" step="1" class="sb-pa" data-id="${b.id}" placeholder="Prix achat" value="${deja.get(b.id)?.prixAchat ?? ''}" style="width:96px">` : ''}
    </div>`).join('');
  majRecapStock();
  openModal('stock-boissons');
}

function majRecapStock() {
  if (document.getElementById('sb-sens').value === 'comptage') {
    const n = [...document.querySelectorAll('#sb-lignes .sb-qte')].filter(i => i.value !== '').length;
    document.getElementById('sb-recap').textContent = n ? `${n} boisson(s) comptée(s)` : '';
    return;
  }
  const prix = new Map(sbEtat.menu.map(b => [b.id, Number(b.prix) || 0]));
  let n = 0, v = 0;
  document.querySelectorAll('#sb-lignes .sb-qte').forEach(i => { const q = Number(i.value) || 0; n += q; v += q * (prix.get(i.dataset.id) || 0); });
  document.getElementById('sb-recap').textContent = n ? `${n} bouteille(s) · ${fmt(v)} au prix de vente` : '';
}

async function enregistrerMouvementStock() {
  const sens = document.getElementById('sb-sens').value;
  const editId = document.getElementById('sb-edit-id').value;
  const body = {
    date: document.getElementById('sb-date').value,
    sens,
    motif: document.getElementById('sb-motif').value,
    note: document.getElementById('sb-note').value.trim(),
  };
  body.lignes = [...document.querySelectorAll('#sb-lignes .sb-qte')]
    .filter(i => sens === 'comptage' ? i.value !== '' : Number(i.value) > 0)
    .map(i => {
      const pa = document.querySelector(`#sb-lignes .sb-pa[data-id="${i.dataset.id}"]`);
      return { menuItemId: i.dataset.id, quantite: Number(i.value), prixAchat: pa && pa.value !== '' ? Number(pa.value) : null };
    });
  if (!body.lignes.length) { toast('Indiquez au moins une quantité', 'warning'); return; }
  const resume = sens === 'comptage' ? `Comptage enregistré : ${body.lignes.length} boisson(s)`
    : `${sens === 'entree' ? 'Entrée' : 'Sortie'} enregistrée : ${body.lignes.reduce((s, l) => s + l.quantite, 0)} bouteille(s)`;
  showLoader();
  const r = await api(`/api/stock-boissons/mouvements${editId ? `/${editId}` : ''}`, { method: editId ? 'PUT' : 'POST', body: JSON.stringify(body) });
  hideLoader();
  if (!r?.id) { toast(r?.error || t('common.error'), 'error'); return; }
  toast(editId ? 'Saisie modifiée' : resume, 'success');
  closeModal('stock-boissons');
  loadStockBoissons();
}

// ─── Export du stock boissons (Excel / PDF) ───
// Ce qui reste à vendre et ce que ça vaut, à la date de fin de la période affichée :
// au prix de vente du menu, et au dernier prix d'achat saisi (quand il y en a un).
// Seules les boissons avec du stock ou un mouvement sont listées (comme à l'écran par défaut).
function sbLignesExport() {
  const e = sbEtat.etat;
  const actives = (e?.lignes || []).filter(l => l.stockDebut || l.entrees || l.sortiesVente || l.sortiesAutres || l.stockFin || l.dernierComptage);
  return TYPES_BOISSON.map(type => ({ type, lignes: actives.filter(l => l.type === type) })).filter(g => g.lignes.length);
}

async function sbAssurerEtat() {
  const [debut, fin] = sbPeriode();
  if (!sbEtat.etat || sbEtat.etat.debut !== debut || sbEtat.etat.fin !== fin) await loadStockBoissons();
  return sbEtat.etat;
}

async function exportStockBoissonsCSV() {
  const e = await sbAssurerEtat();
  if (!e) return;
  const tt = e.totaux;
  const devise = SITE.currency.label;
  const rows = [
    ['ÉTAT DU STOCK BOISSONS — COOK AFRICA'],
    ['Période', `du ${fmtDateOnly(e.debut)} au ${fmtDateOnly(e.fin)}`],
    ['Stock arrêté au', fmtDateOnly(e.fin)],
    ['Généré le', new Date().toLocaleString('fr-FR')],
    [],
    ['VALORISATION'],
    ['Bouteilles / unités en stock', tt.bouteillesEnStock],
    [`Valeur au prix de vente (${devise})`, tt.valeurStock],
    [`Valeur au prix d'achat (${devise})`, tt.valeurAchat],
    ["Boissons en stock sans prix d'achat saisi", tt.sansPrixAchat],
    ['Entrées sur la période', tt.entrees],
    ['Vendues sur la période', tt.sortiesVente],
    ['Casse, offerts, pertes', tt.sortiesAutres],
    ['Écart aux comptages (manquantes)', tt.ecart],
    [],
    ['PAR TYPE DE BOISSON'],
    ['Type', 'Références', 'En stock', `Valeur prix de vente (${devise})`, `Valeur prix d'achat (${devise})`],
    ...(e.parType || []).filter(p => p.bouteilles || p.valeurStock).map(p => [labelTypeBoisson(p.type), p.references, p.bouteilles, p.valeurStock, p.valeurAchat]),
    ['Total', '', tt.bouteillesEnStock, tt.valeurStock, tt.valeurAchat],
    [],
    ['DÉTAIL PAR BOISSON'],
    ['Type', 'Boisson', `Prix de vente (${devise})`, 'Stock début', 'Entrées', 'Vendues', 'Autres sorties', 'Écart comptage',
      'Stock restant', 'Dernier comptage', `Prix d'achat (${devise})`, `Valeur prix de vente (${devise})`, `Valeur prix d'achat (${devise})`],
  ];
  sbLignesExport().forEach(g => g.lignes.forEach(l => rows.push([
    labelTypeBoisson(g.type), l.nom, l.prix, l.stockDebut, l.entrees, l.sortiesVente, l.sortiesAutres, l.ecart,
    l.stockFin, l.dernierComptage || '', l.prixAchat ?? '', l.valeurStock, l.valeurAchat ?? '',
  ])));
  const cellule = (v) => typeof v === 'number' ? String(v) : `"${String(v ?? '').replace(/"/g, '""')}"`;
  const csv = rows.map(l => l.map(cellule).join(';')).join('\r\n');
  const url = URL.createObjectURL(new Blob(['﻿' + csv], { type: 'text/csv;charset=utf-8' }));
  Object.assign(document.createElement('a'), { href: url, download: `stock-boissons-cookafrica-${e.fin}.csv` }).click();
  URL.revokeObjectURL(url);
}

async function exportStockBoissonsPDF() {
  // Fenêtre ouverte tout de suite (avant l'appel réseau) : sinon le navigateur la bloque.
  const w = window.open('', '_blank');
  if (!w) { toast(t('export.pdf_popup_bloquee'), 'warning'); return; }
  w.document.write('<p style="font-family:sans-serif">…</p>');
  const e = await sbAssurerEtat();
  if (!e) { w.close(); return; }
  const tt = e.totaux;
  const esc = escapeHtml;
  const n = (v) => Number(v || 0).toLocaleString(SITE.currency.locale);
  const nv = (v) => (v === null || v === undefined ? '—' : n(v));
  const devise = SITE.currency.label;
  const groupes = sbLignesExport();
  const parType = (e.parType || []).filter(p => p.bouteilles || p.valeurStock);

  const resume = `
    <table class="etroit point">
      <tbody>
        <tr><td>Bouteilles / unités en stock au ${esc(fmtDateOnly(e.fin))}</td><td class="n">${n(tt.bouteillesEnStock)}</td></tr>
        <tr><td>Valeur au prix de vente du menu</td><td class="n"><b>${n(tt.valeurStock)} ${esc(devise)}</b></td></tr>
        <tr><td>Valeur au prix d'achat${tt.sansPrixAchat ? ` <small>(${tt.sansPrixAchat} boisson(s) sans prix d'achat saisi, non comptées)</small>` : ''}</td><td class="n"><b>${n(tt.valeurAchat)} ${esc(devise)}</b></td></tr>
      </tbody>
    </table>
    <table class="etroit">
      <thead><tr><th>Sur la période</th><th class="n">Quantité</th></tr></thead>
      <tbody>
        <tr><td>Entrées (livraisons)</td><td class="n">${n(tt.entrees)}</td></tr>
        <tr><td>Vendues (saisies le soir)</td><td class="n">${n(tt.sortiesVente)} · ${n(tt.valeurVentes)} ${esc(devise)}</td></tr>
        <tr><td>Casse, offerts, pertes</td><td class="n">${n(tt.sortiesAutres)}</td></tr>
        <tr><td>Écart aux comptages</td><td class="n">${tt.ecart ? (tt.ecart > 0 ? `${n(tt.ecart)} manquante(s)` : `${n(-tt.ecart)} en trop`) : 'Aucun'}</td></tr>
      </tbody>
    </table>`;

  const types = `
    <h2>2. Par type de boisson</h2>
    <table class="etroit">
      <thead><tr><th>Type</th><th class="n">En stock</th><th class="n">Valeur prix de vente</th><th class="n">Valeur prix d'achat</th></tr></thead>
      <tbody>${parType.map(p => `<tr><td>${esc(labelTypeBoisson(p.type))}</td><td class="n">${n(p.bouteilles)}</td>
        <td class="n">${n(p.valeurStock)}</td><td class="n">${n(p.valeurAchat)}</td></tr>`).join('')
        || '<tr><td colspan="4" class="vide">Aucun stock</td></tr>'}</tbody>
      <tfoot><tr><td>Total</td><td class="n">${n(tt.bouteillesEnStock)}</td><td class="n">${n(tt.valeurStock)}</td><td class="n">${n(tt.valeurAchat)}</td></tr></tfoot>
    </table>`;

  const detail = `
    <h2>3. Détail par boisson</h2>
    <table>
      <thead><tr><th>Boisson</th><th class="n">Prix vente</th><th class="n">Début</th><th class="n">Entrées</th><th class="n">Vendues</th>
        <th class="n">Autres</th><th class="n">Écart</th><th class="n">Restant</th><th class="n">Prix achat</th><th class="n">Valeur vente</th><th class="n">Valeur achat</th></tr></thead>
      <tbody>${groupes.map(g => {
        const st = g.lignes.reduce((s, l) => s + Math.max(0, l.stockFin), 0);
        const vv = g.lignes.reduce((s, l) => s + l.valeurStock, 0);
        const va = g.lignes.reduce((s, l) => s + (l.valeurAchat || 0), 0);
        return `<tr class="groupe"><td colspan="7">${esc(labelTypeBoisson(g.type))}</td><td class="n">${n(st)}</td><td></td><td class="n">${n(vv)}</td><td class="n">${n(va)}</td></tr>`
          + g.lignes.map(l => `<tr><td>${esc(l.nom)}</td><td class="n">${n(l.prix)}</td><td class="n">${n(l.stockDebut)}</td>
            <td class="n">${l.entrees ? n(l.entrees) : ''}</td><td class="n">${l.sortiesVente ? n(l.sortiesVente) : ''}</td>
            <td class="n">${l.sortiesAutres ? n(l.sortiesAutres) : ''}</td><td class="n">${l.ecart ? (l.ecart > 0 ? '−' : '+') + n(Math.abs(l.ecart)) : ''}</td>
            <td class="n${l.stockFin < 0 ? ' neg' : ''}"><b>${n(l.stockFin)}</b>${l.dernierComptage ? ' ✓' : ''}</td>
            <td class="n">${nv(l.prixAchat)}</td><td class="n">${n(l.valeurStock)}</td><td class="n">${nv(l.valeurAchat)}</td></tr>`).join('');
      }).join('') || '<tr><td colspan="11" class="vide">Aucun mouvement sur cette période</td></tr>'}</tbody>
      <tfoot><tr><td colspan="7">Total</td><td class="n">${n(tt.bouteillesEnStock)}</td><td></td><td class="n">${n(tt.valeurStock)}</td><td class="n">${n(tt.valeurAchat)}</td></tr></tfoot>
    </table>
    <p class="note">✓ = stock compté le soir (sinon calculé : entrées − sorties). Prix d'achat = dernier prix saisi sur une entrée de stock.
      Un stock négatif signale une saisie à vérifier ; il n'est pas compté dans la valeur.</p>`;

  w.document.open();
  w.document.write(`<!DOCTYPE html><html><head><meta charset="utf-8"><title>Stock boissons ${esc(e.fin)}</title>
    <style>
      @page { size: A4; margin: 10mm; }
      * { box-sizing: border-box; }
      body { font-family: Arial, Helvetica, sans-serif; color: #111; font-size: 9.5pt; margin: 0 auto; padding: 0; width: 190mm; }
      header { display: flex; justify-content: space-between; align-items: flex-end; gap: 12px; border-bottom: 2px solid #111; padding-bottom: 4px; margin-bottom: 8px; }
      header h1 { font-size: 15pt; margin: 0; }
      header .meta { text-align: right; font-size: 9pt; line-height: 1.4; }
      h2 { font-size: 11.5pt; margin: 10px 0 4px; border-left: 4px solid #111; padding-left: 6px; }
      table { width: 100%; border-collapse: collapse; margin-bottom: 6px; }
      tr { page-break-inside: avoid; }
      thead { display: table-header-group; }
      th, td { border: 1px solid #999; padding: 2px 4px; text-align: left; vertical-align: top; }
      th { background: #eee; font-size: 8.5pt; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
      tfoot td { font-weight: bold; border-top: 2px solid #111; }
      .groupe td { background: #f4f4f4; font-weight: bold; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
      .n { text-align: right; white-space: nowrap; }
      .neg { color: #b00020; }
      .vide { text-align: center; color: #666; font-style: italic; }
      .etroit { width: auto; min-width: 60%; }
      .point td { font-size: 10.5pt; }
      .note { font-size: 8.5pt; color: #444; margin: 2px 0 0; }
      footer { margin-top: 10px; font-size: 8pt; color: #666; border-top: 1px solid #ccc; padding-top: 3px; }
      @media screen and (max-width: 200mm) { body { width: auto; } }
    </style></head><body>
    <header><div><h1>État du stock boissons</h1><div>Cook Africa · montants en ${esc(devise)}</div></div>
      <div class="meta">Période : <b>du ${esc(fmtDateOnly(e.debut))} au ${esc(fmtDateOnly(e.fin))}</b><br>Stock arrêté au ${esc(fmtDateOnly(e.fin))}<br>Généré le ${esc(new Date().toLocaleString('fr-FR'))}</div></header>
    <h2>1. Valorisation du stock restant</h2>
    ${resume}${types}${detail}
    <footer>Stock saisi à la main (entrées, sorties du soir, comptages) — page Stock boissons.</footer>
    </body></html>`);
  w.document.close();
  setTimeout(() => {
    let pages = 1;
    try { pages = ajusterALaPage(w.document); } catch { /* imprimé à taille normale */ }
    if (pages > 1) toast(t('export.pdf_recto_verso'), 'info');
    try { w.focus(); w.print(); } catch { /* l'utilisateur imprime à la main */ }
  }, 400);
}

document.getElementById('btn-sb-csv')?.addEventListener('click', exportStockBoissonsCSV);
document.getElementById('btn-sb-pdf')?.addEventListener('click', exportStockBoissonsPDF);
document.getElementById('btn-sb-afficher')?.addEventListener('click', loadStockBoissons);
document.getElementById('btn-sb-entree')?.addEventListener('click', () => ouvrirMouvementStock('entree'));
document.getElementById('btn-sb-sortie')?.addEventListener('click', () => ouvrirMouvementStock('sortie'));
document.getElementById('btn-sb-comptage')?.addEventListener('click', () => ouvrirMouvementStock('comptage'));
document.getElementById('btn-sb-enregistrer')?.addEventListener('click', enregistrerMouvementStock);
document.getElementById('sb-toutes')?.addEventListener('change', renderStockBoissons);
document.getElementById('sb-recherche')?.addEventListener('input', renderStockBoissons);
document.getElementById('sb-lignes')?.addEventListener('input', majRecapStock);
document.getElementById('sb-filtre')?.addEventListener('input', (e) => {
  const q = e.target.value.trim().toLowerCase();
  document.querySelectorAll('#sb-lignes .sb-ligne').forEach(el => { el.style.display = !q || el.dataset.nom.includes(q) ? 'flex' : 'none'; });
});

// ─── FOURNITURES (mouchoirs, Omo, savon liquide…) ──────
// Voir server/utils/fournitures.js. Admin et caissière saisissent ; l'admin gère les articles.
// Un article est « à racheter » au seuil ou en dessous, ou s'il reste moins de 3 jours au
// rythme des 14 derniers jours : bandeau en tête de page, carte du tableau de bord, pastille
// dans le menu, et notification (cloche) au moment où il bascule.
const FO_UNITES = ['pièce', 'paquet', 'sachet', 'bidon', 'flacon', 'rouleau', 'carton', 'boîte', 'litre', 'kg'];
const FO_CATEGORIES = { hygiene: 'Hygiène', entretien: 'Entretien', cuisine: 'Cuisine', emballage: 'Emballages', autre: 'Autre' };
const FO_MOTIFS = {
  entree: { achat: 'Achat / réception', correction: 'Correction (oubli, erreur)' },
  sortie: { utilisation: 'Utilisé', perte: 'Perdu, abîmé', correction: 'Correction (erreur de saisie)' },
  comptage: { stock: 'Comptage' },
};
const FO_TITRES = { entree: 'Entrée (achat)', sortie: 'Sortie du jour', comptage: 'Comptage' };
const FO_BADGES = {
  entree: ['Entrée', '#dcfce7;color:#166534'], sortie: ['Sortie', '#ffedd5;color:#9a3412'],
  comptage: ['Comptage', '#dbeafe;color:#1e40af'],
};
const FO_NIVEAUX = {
  rupture: ['Épuisé', '#fee2e2;color:#991b1b', 'fa-times-circle'],
  bas: ['À racheter', '#ffedd5;color:#9a3412', 'fa-exclamation-triangle'],
  ok: ['OK', '#dcfce7;color:#166534', 'fa-check'],
  inconnu: ['Pas encore saisi', '#f3f4f6;color:#6b7280', 'fa-question'],
};
const foEtat = { etat: null, mouvements: [], articles: [] };

// « 1,5 bidon », « 3 paquets »
const foQte = (q, unite) => {
  const n = Number(q || 0);
  const txt = n.toLocaleString('fr-FR', { maximumFractionDigits: 2 });
  return unite ? `${txt} ${unite}${Math.abs(n) > 1 && !/[sx]$/.test(unite) ? 's' : ''}` : txt;
};
const foBadgeNiveau = (niveau) => {
  const [label, couleurs, icone] = FO_NIVEAUX[niveau] || FO_NIVEAUX.inconnu;
  return `<span class="badge-status" style="background:${couleurs}"><i class="fas ${icone}"></i> ${label}</span>`;
};
const foEstAdmin = () => state.user?.role === 'admin';

function foPeriode() {
  const d = document.getElementById('fo-debut');
  const f = document.getElementById('fo-fin');
  if (!f.value) f.value = today();
  if (!d.value) { const x = new Date(`${f.value}T00:00:00Z`); x.setUTCDate(x.getUTCDate() - 6); d.value = x.toISOString().slice(0, 10); }
  if (d.value > f.value) d.value = f.value;
  return [d.value, f.value];
}

async function loadFournitures() {
  const [debut, fin] = foPeriode();
  const [etat, mouvements, articles] = await Promise.all([
    api(`/api/fournitures/etat?debut=${debut}&fin=${fin}`),
    api(`/api/fournitures/mouvements?debut=${debut}&fin=${fin}`),
    api('/api/fournitures/articles'),
  ]);
  if (!etat) return;
  Object.assign(foEtat, { etat, mouvements: mouvements || [], articles: articles || [] });
  document.querySelectorAll('#page-fournitures .fo-admin').forEach(el => { el.style.display = foEstAdmin() ? '' : 'none'; });
  const actifs = foEtat.articles.filter(a => a.actif !== false);
  document.getElementById('fo-demarrage').style.display = actifs.length ? 'none' : '';
  renderFournituresAlertes();
  renderFournituresStock();
  renderFournituresJours();
  renderFournituresMouvements();
  // La date de fin peut être passée : la pastille et le tableau de bord suivent aujourd'hui.
  if (fin === today()) majPastilleFournitures(etat.alertes.length);
  else loadAlertesFournitures(true);
}

function renderFournituresAlertes() {
  const el = document.getElementById('fo-alertes');
  const alertes = foEtat.etat.alertes;
  if (!alertes.length) { el.style.display = 'none'; return; }
  const fin = foEtat.etat.fin;
  el.innerHTML = `<div class="fo-alertes-titre"><i class="fas fa-shopping-basket"></i> À racheter${fin !== today() ? ` (au ${fmtDateOnly(fin)})` : ''}</div>
    <div class="fo-alertes-liste">${alertes.map(l => `
      <span class="fo-chip fo-chip-${l.niveau}">
        <strong>${escapeHtml(l.nom)}</strong>
        ${l.niveau === 'rupture' ? 'épuisé' : `reste ${foQte(l.stockFin, l.unite)}${l.joursRestants !== null ? ` · ≈ ${l.joursRestants} j` : ''}`}
      </span>`).join('')}</div>`;
  el.style.display = '';
}

function renderFournituresStock() {
  const lignes = foEtat.etat.lignes.filter(l => l.actif);
  const ordre = { rupture: 0, bas: 1, ok: 2, inconnu: 3 };
  lignes.sort((a, b) => ordre[a.niveau] - ordre[b.niveau] || a.nom.localeCompare(b.nom, 'fr'));
  const admin = foEstAdmin();
  document.getElementById('fo-tbody').innerHTML = lignes.length ? lignes.map(l => {
    const duree = l.joursRestants === null ? '—'
      : l.joursRestants === 0 ? 'moins d\'1 jour' : `≈ ${l.joursRestants} jour${l.joursRestants > 1 ? 's' : ''}`;
    const compte = l.dernierComptage ? ` <i class="fas fa-clipboard-check" style="color:#1e40af;font-size:.75rem" title="Compté le ${fmtDateOnly(l.dernierComptage)}"></i>` : '';
    return `
    <tr>
      <td data-label="Article"><strong>${escapeHtml(l.nom)}</strong><br><small style="color:var(--gray)">${FO_CATEGORIES[l.categorie] || ''}</small></td>
      <td data-label="Reste"><strong style="${l.niveau === 'rupture' ? 'color:var(--danger)' : ''}">${l.niveau === 'inconnu' ? '—' : foQte(l.stockFin, l.unite)}</strong>${compte}</td>
      <td data-label="Seuil d'alerte">${foQte(l.seuil, l.unite)}</td>
      <td data-label="Utilisé / jour">${l.consommeParJour ? foQte(l.consommeParJour) : '—'}</td>
      <td data-label="Durée restante">${duree}</td>
      <td data-label="Entrées">${l.entrees ? foQte(l.entrees) : ''}</td>
      <td data-label="Utilisé">${l.sorties + Math.max(0, l.ecart) ? foQte(l.sorties + Math.max(0, l.ecart)) : ''}${l.ecart > 0 ? ` <small style="color:var(--gray)" title="Manquant au comptage, non noté en sortie">(dont ${foQte(l.ecart)} au comptage)</small>` : ''}</td>
      <td data-label="État">${foBadgeNiveau(l.niveau)}</td>
      ${admin ? `<td data-label="Actions"><button class="btn btn-secondary btn-sm" onclick="modifierArticleFourniture('${l.articleId}')" title="Modifier l'article"><i class="fas fa-pen"></i></button></td>` : ''}
    </tr>`;
  }).join('')
    : `<tr><td colspan="${admin ? 9 : 8}" style="text-align:center;color:var(--gray);padding:24px">Aucun article suivi.</td></tr>`;
}

// Articles en lignes, jours en colonnes : la quantité restante chaque soir, et dessous ce qui
// a été utilisé (−) ou reçu (+) ce jour-là. Défile en largeur, la colonne Article reste fixe.
function renderFournituresJours() {
  const e = foEtat.etat;
  const table = document.getElementById('fo-jours');
  const lignes = e.lignes.filter(l => l.actif && l.niveau !== 'inconnu');
  if (!e.jours.length) {
    table.innerHTML = `<tbody><tr><td style="text-align:center;color:var(--gray);padding:18px">Période trop longue pour le détail jour par jour (${e.maxJoursDetail} jours au plus).</td></tr></tbody>`;
    return;
  }
  if (!lignes.length) {
    table.innerHTML = '<tbody><tr><td style="text-align:center;color:var(--gray);padding:18px">Rien de saisi pour l\'instant.</td></tr></tbody>';
    return;
  }
  const jours = e.jours.slice().reverse(); // le plus récent à gauche, à côté du nom
  const cellule = (l, d) => {
    const j = l.parJour[d];
    if (j.stock === null) return '<td class="n fo-vide">–</td>';
    const bas = j.stock <= 0 ? ' fo-rupture' : j.stock <= l.seuil ? ' fo-bas' : '';
    const mvt = [j.conso ? `<span class="fo-conso">−${foQte(j.conso)}</span>` : '', j.entree ? `<span class="fo-entree">+${foQte(j.entree)}</span>` : ''].filter(Boolean).join(' ');
    return `<td class="n${bas}"><strong>${foQte(j.stock)}</strong>${mvt ? `<br><small>${mvt}</small>` : ''}</td>`;
  };
  table.innerHTML = `
    <thead><tr><th class="fo-col-article">Article</th>${jours.map(d => `<th class="n" title="${fmtDateOnly(d)}">${jourCourt(d)}</th>`).join('')}</tr></thead>
    <tbody>${lignes.map(l => `
      <tr><td class="fo-col-article"><strong>${escapeHtml(l.nom)}</strong> <small style="color:var(--gray)">${escapeHtml(l.unite)}</small></td>${jours.map(d => cellule(l, d)).join('')}</tr>`).join('')}
    </tbody>`;
}

function renderFournituresMouvements() {
  const tb = document.getElementById('fo-mouvements');
  tb.innerHTML = foEtat.mouvements.length ? foEtat.mouvements.map(m => {
    const [badge, couleurs] = FO_BADGES[m.sens] || [m.sens, '#eee;color:#333'];
    const motif = m.sens === 'comptage' ? '' : (FO_MOTIFS[m.sens]?.[m.motif] || m.motif);
    const unites = new Map(foEtat.articles.map(a => [a.id, a.unite]));
    const modifie = m.modifieAt ? `<br><small>modifiée par ${escapeHtml(m.modifieByNom || m.modifieBy || '')}</small>` : '';
    return `
    <tr>
      <td data-label="Date" style="font-size:.82rem">${fmtDateOnly(m.date)}</td>
      <td data-label="Saisie"><span class="badge-status" style="background:${couleurs}">${badge}</span> <span style="font-size:.8rem;color:var(--gray)">${escapeHtml(motif)}</span></td>
      <td data-label="Articles" style="font-size:.82rem">${(m.lignes || []).map(l => `${escapeHtml(l.nom)} : ${foQte(l.quantite, unites.get(l.articleId))}`).join('<br>')}</td>
      <td data-label="Note" style="font-size:.8rem;color:var(--gray)">${escapeHtml(m.note || '')}</td>
      <td data-label="Saisie par" style="font-size:.8rem;color:var(--gray)">${escapeHtml(m.createdByNom || m.createdBy || '')}${modifie}</td>
      <td data-label="Actions" style="white-space:nowrap">
        <button class="btn btn-secondary btn-sm" onclick="modifierSaisieFourniture('${m.id}')" title="Modifier"><i class="fas fa-pen"></i></button>
        <button class="btn btn-danger btn-sm" onclick="supprimerSaisieFourniture('${m.id}')" title="Supprimer"><i class="fas fa-trash"></i></button>
      </td>
    </tr>`;
  }).join('')
    : '<tr><td colspan="6" style="text-align:center;color:var(--gray);padding:18px">Aucune saisie sur cette période.</td></tr>';
}

// ── Saisie (entrée, sortie, comptage) ──
// `m` : saisie existante à modifier.
async function ouvrirSaisieFourniture(sens, m = null) {
  if (!foEtat.etat) await loadFournitures();
  // Stock d'aujourd'hui pour l'aide « reste : … » (la page peut afficher une autre période).
  const etatJour = foEtat.etat?.fin === today() ? foEtat.etat : await api(`/api/fournitures/etat?debut=${today()}&fin=${today()}`);
  const stock = new Map((etatJour?.lignes || []).map(l => [l.articleId, l]));
  const dansSaisie = new Set((m?.lignes || []).map(l => l.articleId));
  const articles = foEtat.articles.filter(a => a.actif !== false || dansSaisie.has(a.id))
    .sort((a, b) => a.nom.localeCompare(b.nom, 'fr'));
  if (!articles.length) { toast('Ajoutez d\'abord les articles à suivre', 'warning'); return; }

  document.getElementById('fo-sens').value = sens;
  document.getElementById('fo-edit-id').value = m?.id || '';
  document.getElementById('fo-modal-titre').textContent = (m ? 'Modifier : ' : '') + FO_TITRES[sens];
  const motif = document.getElementById('fo-motif');
  motif.innerHTML = Object.entries(FO_MOTIFS[sens]).map(([k, v]) => `<option value="${k}">${v}</option>`).join('');
  motif.value = m?.motif || Object.keys(FO_MOTIFS[sens])[0];
  document.getElementById('fo-motif-label').style.display = sens === 'comptage' ? 'none' : '';
  const date = document.getElementById('fo-date');
  date.value = m?.date || today();
  date.max = today();
  document.getElementById('fo-note').value = m?.note || '';
  document.getElementById('fo-note').placeholder = { entree: 'Où acheté, prix…', sortie: 'Pour quoi faire…', comptage: 'Compté par…' }[sens];
  document.getElementById('fo-filtre').value = '';
  document.getElementById('fo-aide').textContent = {
    entree: 'Indiquez ce qui a été acheté ou reçu. Laissez vide les articles non concernés.',
    sortie: 'Indiquez ce qui a été sorti de la réserve aujourd\'hui. Laissez vide les articles non concernés.',
    comptage: 'Comptez ce qui reste vraiment et indiquez-le (0 s\'il n\'y a plus rien). Laissez vide ce qui n\'a pas été compté. La différence avec le stock attendu est comptée comme utilisée.',
  }[sens];
  const deja = new Map((m?.lignes || []).map(l => [l.articleId, l.quantite]));
  document.getElementById('fo-lignes').innerHTML = articles.map(a => {
    const s = stock.get(a.id);
    const info = !s || s.niveau === 'inconnu' ? 'pas encore saisi' : `reste ${foQte(s.stockFin, a.unite)}`;
    const alerte = s && (s.niveau === 'bas' || s.niveau === 'rupture') ? ' style="color:#9a3412"' : '';
    return `
    <div class="fo-ligne" data-nom="${escapeHtml(a.nom.toLowerCase())}">
      <span style="flex:1;font-size:.88rem">${escapeHtml(a.nom)}<br><small${alerte}>${info}</small></span>
      <input type="number" min="0" step="any" inputmode="decimal" class="fo-qte" data-id="${a.id}" placeholder="${sens === 'comptage' ? '—' : '0'}" value="${deja.has(a.id) ? deja.get(a.id) : ''}">
      <span class="fo-unite">${escapeHtml(a.unite)}</span>
    </div>`;
  }).join('');
  openModal('fournitures');
}

async function enregistrerSaisieFourniture() {
  const sens = document.getElementById('fo-sens').value;
  const editId = document.getElementById('fo-edit-id').value;
  const body = {
    date: document.getElementById('fo-date').value,
    sens,
    motif: document.getElementById('fo-motif').value,
    note: document.getElementById('fo-note').value.trim(),
    lignes: [...document.querySelectorAll('#fo-lignes .fo-qte')]
      .filter(i => (sens === 'comptage' ? i.value !== '' : Number(i.value) > 0))
      .map(i => ({ articleId: i.dataset.id, quantite: Number(i.value) })),
  };
  if (!body.lignes.length) { toast('Indiquez au moins une quantité', 'warning'); return; }
  showLoader();
  const r = await api(`/api/fournitures/mouvements${editId ? `/${editId}` : ''}`, { method: editId ? 'PUT' : 'POST', body: JSON.stringify(body) });
  hideLoader();
  if (!r?.id) { toast(r?.error || t('common.error'), 'error'); return; }
  closeModal('fournitures');
  toast(editId ? 'Saisie modifiée' : `${FO_TITRES[sens]} enregistré${sens === 'sortie' || sens === 'entree' ? 'e' : ''}`, 'success');
  const bascules = r.alertes || [];
  if (bascules.length) {
    toast(`À racheter : ${bascules.map(a => `${a.nom}${a.niveau === 'rupture' ? ' (épuisé)' : ''}`).join(', ')}`, 'warning');
  }
  loadFournitures();
}

window.modifierSaisieFourniture = (id) => {
  const m = foEtat.mouvements.find(x => x.id === id);
  if (m && FO_MOTIFS[m.sens]) ouvrirSaisieFourniture(m.sens, m);
};

window.supprimerSaisieFourniture = async (id) => {
  if (!(await confirmDialog('Supprimer cette saisie ? Le stock sera recalculé sans elle.', { danger: true }))) return;
  const r = await api(`/api/fournitures/mouvements/${id}`, { method: 'DELETE' });
  if (!r?.message) { toast(r?.error || t('common.error'), 'error'); return; }
  toast('Saisie supprimée', 'success');
  loadFournitures();
};

// ── Articles (admin) ──
function ouvrirArticleFourniture(a = null) {
  document.getElementById('fo-article-titre').textContent = a ? 'Modifier l\'article' : 'Nouvel article';
  document.getElementById('fo-article-id').value = a?.id || '';
  document.getElementById('fo-article-nom').value = a?.nom || '';
  document.getElementById('fo-article-unite').innerHTML = FO_UNITES.map(u => `<option value="${u}">${u}</option>`).join('');
  document.getElementById('fo-article-unite').value = a?.unite || 'pièce';
  document.getElementById('fo-article-categorie').innerHTML = Object.entries(FO_CATEGORIES).map(([k, v]) => `<option value="${k}">${v}</option>`).join('');
  document.getElementById('fo-article-categorie').value = a?.categorie || 'hygiene';
  document.getElementById('fo-article-seuil').value = a?.seuil ?? '';
  document.getElementById('btn-fo-article-retirer').style.display = a ? '' : 'none';
  openModal('fourniture-article');
}

window.modifierArticleFourniture = (id) => {
  const a = foEtat.articles.find(x => x.id === id);
  if (a) ouvrirArticleFourniture(a);
};

async function enregistrerArticleFourniture() {
  const id = document.getElementById('fo-article-id').value;
  const body = {
    nom: document.getElementById('fo-article-nom').value.trim(),
    unite: document.getElementById('fo-article-unite').value,
    categorie: document.getElementById('fo-article-categorie').value,
    seuil: document.getElementById('fo-article-seuil').value === '' ? NaN : Number(document.getElementById('fo-article-seuil').value),
  };
  if (!body.nom) { toast('Nom de l\'article requis', 'warning'); return; }
  if (!(body.seuil >= 0)) { toast('Indiquez le seuil d\'alerte (0 ou plus)', 'warning'); return; }
  showLoader();
  const r = await api(`/api/fournitures/articles${id ? `/${id}` : ''}`, { method: id ? 'PUT' : 'POST', body: JSON.stringify(body) });
  hideLoader();
  if (!r?.id) { toast(r?.error || t('common.error'), 'error'); return; }
  closeModal('fourniture-article');
  toast(id ? 'Article modifié' : 'Article ajouté', 'success');
  loadFournitures();
}

async function retirerArticleFourniture() {
  const id = document.getElementById('fo-article-id').value;
  const a = foEtat.articles.find(x => x.id === id);
  if (!a || !(await confirmDialog(`Ne plus suivre « ${a.nom} » ? Ses anciennes saisies sont gardées.`, { danger: true }))) return;
  const r = await api(`/api/fournitures/articles/${id}`, { method: 'PUT', body: JSON.stringify({ actif: false }) });
  if (!r?.id) { toast(r?.error || t('common.error'), 'error'); return; }
  closeModal('fourniture-article');
  toast('Article retiré', 'success');
  loadFournitures();
}

async function ajouterArticlesCourants() {
  showLoader();
  const r = await api('/api/fournitures/articles/courants', { method: 'POST', body: '{}' });
  hideLoader();
  if (r?.ajoutes === undefined) { toast(r?.error || t('common.error'), 'error'); return; }
  toast(`${r.ajoutes} article(s) ajouté(s). Faites un premier comptage pour démarrer.`, 'success');
  await loadFournitures();
  ouvrirSaisieFourniture('comptage');
}

// ── Alertes hors de la page : pastille du menu et carte du tableau de bord ──
const foVoitPage = () => PAGE_ROLES.fournitures.includes(state.user?.role);
window.ouvrirPageFournitures = () => navigateTo('fournitures');

function majPastilleFournitures(n) {
  const b = document.getElementById('fo-nav-badge');
  if (!b) return;
  b.textContent = n;
  b.style.display = n ? '' : 'none';
}

// Le tableau de bord se recharge à chaque commande pendant le service : les alertes ne sont
// relues qu'une fois par minute, sauf `force` (une saisie de fournitures vient d'arriver).
let _foAlertesTs = 0;
async function loadAlertesFournitures(force = false) {
  if (!foVoitPage()) return;
  if (!force && Date.now() - _foAlertesTs < 60_000) return;
  _foAlertesTs = Date.now();
  const alertes = await api('/api/fournitures/alertes');
  if (!Array.isArray(alertes)) return;
  majPastilleFournitures(alertes.length);
  const card = document.getElementById('dash-fournitures-card');
  if (!card) return;
  card.style.display = alertes.length ? '' : 'none';
  document.getElementById('dash-fournitures').innerHTML = alertes.map(a => `
    <div class="list-item" style="cursor:pointer" onclick="ouvrirPageFournitures()">
      <span>${escapeHtml(a.nom)}</span>
      <span style="display:flex;align-items:center;gap:8px">
        <span style="font-size:.78rem;color:var(--gray)">${a.niveau === 'rupture' ? '' : `reste ${foQte(a.stock, a.unite)}${a.joursRestants !== null ? ` · ≈ ${a.joursRestants} j` : ''}`}</span>
        ${foBadgeNiveau(a.niveau)}
      </span>
    </div>`).join('');
}

// Export Excel : état à la date de fin, puis jour par jour.
async function exportFournituresCSV() {
  const [debut, fin] = foPeriode();
  if (!foEtat.etat || foEtat.etat.debut !== debut || foEtat.etat.fin !== fin) await loadFournitures();
  const e = foEtat.etat;
  if (!e) return;
  const lignes = e.lignes.filter(l => l.actif);
  const num = (v) => (v === null || v === undefined ? '' : String(v).replace('.', ','));
  const rows = [
    ['STOCK DES FOURNITURES — COOK AFRICA'],
    ['Période', `du ${fmtDateOnly(e.debut)} au ${fmtDateOnly(e.fin)}`],
    ['Généré le', new Date().toLocaleString('fr-FR')],
    [],
    ['ÉTAT AU ' + fmtDateOnly(e.fin)],
    ['Article', 'Catégorie', 'Unité', 'Stock début', 'Entrées', 'Sorties', 'Écart aux comptages', 'Reste', 'Seuil d\'alerte', 'Utilisé par jour (14 j)', 'Jours restants', 'État'],
    ...lignes.map(l => [l.nom, FO_CATEGORIES[l.categorie] || '', l.unite, num(l.stockDebut), num(l.entrees), num(l.sorties), num(l.ecart),
      l.niveau === 'inconnu' ? '' : num(l.stockFin), num(l.seuil), num(l.consommeParJour), num(l.joursRestants), FO_NIVEAUX[l.niveau][0]]),
  ];
  if (e.jours.length) {
    const suivis = lignes.filter(l => l.niveau !== 'inconnu');
    rows.push([], ['RESTE EN FIN DE JOURNÉE'], ['Date', ...suivis.map(l => `${l.nom} (${l.unite})`)]);
    e.jours.forEach(d => rows.push([fmtDateOnly(d), ...suivis.map(l => num(l.parJour[d].stock))]));
    rows.push([], ['UTILISÉ DANS LA JOURNÉE (sorties + écarts aux comptages)'], ['Date', ...suivis.map(l => `${l.nom} (${l.unite})`)]);
    e.jours.forEach(d => rows.push([fmtDateOnly(d), ...suivis.map(l => num(l.parJour[d].conso || ''))]));
  }
  const cellule = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const csv = rows.map(l => l.map(cellule).join(';')).join('\r\n');
  const url = URL.createObjectURL(new Blob(['﻿' + csv], { type: 'text/csv;charset=utf-8' }));
  Object.assign(document.createElement('a'), { href: url, download: `fournitures-cookafrica-${e.fin}.csv` }).click();
  URL.revokeObjectURL(url);
}

document.getElementById('btn-fo-afficher')?.addEventListener('click', loadFournitures);
document.getElementById('btn-fo-sortie')?.addEventListener('click', () => ouvrirSaisieFourniture('sortie'));
document.getElementById('btn-fo-entree')?.addEventListener('click', () => ouvrirSaisieFourniture('entree'));
document.getElementById('btn-fo-comptage')?.addEventListener('click', () => ouvrirSaisieFourniture('comptage'));
document.getElementById('btn-fo-article')?.addEventListener('click', () => ouvrirArticleFourniture());
document.getElementById('btn-fo-demarrage')?.addEventListener('click', ajouterArticlesCourants);
document.getElementById('btn-fo-csv')?.addEventListener('click', exportFournituresCSV);
document.getElementById('btn-fo-enregistrer')?.addEventListener('click', enregistrerSaisieFourniture);
document.getElementById('btn-fo-article-enregistrer')?.addEventListener('click', enregistrerArticleFourniture);
document.getElementById('btn-fo-article-retirer')?.addEventListener('click', retirerArticleFourniture);
document.getElementById('fo-filtre')?.addEventListener('input', (e) => {
  const q = e.target.value.trim().toLowerCase();
  document.querySelectorAll('#fo-lignes .fo-ligne').forEach(el => { el.style.display = !q || el.dataset.nom.includes(q) ? '' : 'none'; });
});

// ─── DÉPENSES ──────────────────────────────────────────
// Clés identiques à server/utils/depenses.js#CATEGORIES_DEPENSES.
const CATEGORIES_DEPENSES = [
  'marche-vivres', 'achat-boissons', 'emballages', 'hygiene-entretien', 'gaz', 'transport',
  'electricite-eau', 'loyer', 'salaires', 'entretien-materiel', 'autre',
];
// Icône, exemples (pour guider la personne qui saisit) et détail proposé d'office.
const CAT_DEPENSE_INFO = {
  'marche-vivres':      { icon: 'carrot',      exemples: 'Tomates, oignons, poisson, poulet, riz, huile, attiéké, piment…', detail: true },
  'achat-boissons':     { icon: 'wine-bottle', exemples: 'Casiers de bière, eau, sucreries, jus, vin (pensez aussi à l\'entrée du stock boissons)' },
  emballages:           { icon: 'box-open',    exemples: 'Bols, sachets, papier film, barquettes, pots à sauce, couverts jetables…', detail: true },
  'hygiene-entretien':  { icon: 'pump-soap',   exemples: 'Kleenex, Omo, savon, Javel, éponges, sacs poubelle…', detail: true },
  gaz:                  { icon: 'fire',        exemples: 'Bouteille de gaz, charbon' },
  transport:            { icon: 'motorcycle',  exemples: 'Taxi pour le marché, livraisons, moto' },
  'electricite-eau':    { icon: 'bolt',        exemples: 'Électricité, eau, recharge compteur' },
  loyer:                { icon: 'home',        exemples: 'Loyer, charges du local' },
  salaires:             { icon: 'user-friends', exemples: 'Salaires, avances, primes' },
  'entretien-materiel': { icon: 'tools',       exemples: 'Réparations, ustensiles, petit matériel' },
  autre:                { icon: 'ellipsis-h',  exemples: 'Tout ce qui n\'entre pas ailleurs' },
};
const GROUPES_DEPENSES = [
  { cle: 'nourriture', label: 'Nourriture (marché)', icon: 'carrot', cats: ['marche-vivres'] },
  { cle: 'boissons', label: 'Achats boissons', icon: 'wine-bottle', cats: ['achat-boissons'] },
  { cle: 'frais-generaux', label: 'Frais généraux', icon: 'box-open', cats: ['emballages', 'hygiene-entretien', 'gaz', 'transport', 'electricite-eau', 'loyer', 'entretien-materiel', 'autre'] },
  { cle: 'personnel', label: 'Personnel', icon: 'user-friends', cats: ['salaires'] },
];
const groupeDeCategorie = (cat) => GROUPES_DEPENSES.find(g => g.cats.includes(cat))?.cle || 'frais-generaux';
const LIBELLES_CAT_DEPENSE = {
  emballages: 'Emballages', 'hygiene-entretien': 'Hygiène / entretien', loyer: 'Loyer / charges',
};
const labelCategorieDepense = (cat) => LIBELLES_CAT_DEPENSE[cat] || t(`depenses.cat_${cat}`);
const labelModePaiement = (m) => t(`modal.mode_${m}`);
const depEstAdmin = () => state.user?.role === 'admin';

function isoDate(d) { return d.toISOString().split('T')[0]; }

// Plage [debut, fin] d'une période autour d'une date de référence (semaine du lundi au
// dimanche, comme le bilan côté serveur — utils/bilan.js#lundiDe).
function plagePeriode(periode, ref) {
  const d = new Date(`${ref}T00:00:00Z`);
  if (periode === 'semaine') {
    const lundi = new Date(d); lundi.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7));
    const dimanche = new Date(lundi); dimanche.setUTCDate(lundi.getUTCDate() + 6);
    return [isoDate(lundi), isoDate(dimanche)];
  }
  if (periode === 'mois') {
    const debut = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1));
    const fin   = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0));
    return [isoDate(debut), isoDate(fin)];
  }
  return [ref, ref];
}

function decalerJour(date, n) {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return isoDate(d);
}

function syncDepensePeriodeUI() {
  const perso = document.getElementById('dep-periode').value === 'perso';
  document.getElementById('dep-ref').style.display = perso ? 'none' : '';
  document.getElementById('dep-perso').style.display = perso ? 'inline-flex' : 'none';
}

function plageDepensesCourante() {
  if (!depEstAdmin()) return [decalerJour(today(), -1), today()];
  const periode = document.getElementById('dep-periode').value;
  if (periode === 'perso') {
    return [document.getElementById('dep-start').value, document.getElementById('dep-end').value];
  }
  const refEl = document.getElementById('dep-ref');
  if (!refEl.value) refEl.value = today();
  return plagePeriode(periode, refEl.value);
}

async function loadDepenses() {
  const admin = depEstAdmin();
  // Caissière : hier et aujourd'hui seulement (imposé par le serveur), pas de choix de période.
  ['dep-periode', 'dep-ref', 'dep-perso', 'btn-load-depenses'].forEach(id => {
    const el = document.getElementById(id);
    if (el && !admin) el.style.display = 'none';
  });
  document.getElementById('dep-note-caissiere').style.display = admin ? 'none' : '';
  if (admin) syncDepensePeriodeUI();
  const [debut, fin] = plageDepensesCourante();
  if (!debut || !fin) { toast(t('depenses.choisir_periode'), 'warning'); return; }

  const data = await api(`/api/depenses?debut=${debut}&fin=${fin}`);
  if (!data) return;
  state.depenses = data.depenses || [];

  document.getElementById('dep-total').textContent = fmt(data.total);
  document.getElementById('dep-periode-label').textContent = debut === fin
    ? fmtDateOnly(debut) : t('depenses.du_au', { debut: fmtDateOnly(debut), fin: fmtDateOnly(fin) });

  const parCat = {};
  state.depenses.forEach(d => { parCat[d.categorie] = (parCat[d.categorie] || 0) + d.montant; });
  document.getElementById('dep-par-categorie').innerHTML =
    Object.entries(parCat).sort((a, b) => b[1] - a[1])
      .map(([cat, total]) => `<li><span>${escapeHtml(labelCategorieDepense(cat))}</span><strong>${fmt(total)}</strong></li>`)
      .join('') || `<li><span>${t('rapports.aucune_donnee')}</span></li>`;

  // Les 4 grandes familles : ce que coûte la nourriture, les boissons, le fonctionnement, le personnel.
  const total = data.total || 0;
  document.getElementById('dep-groupes').innerHTML = GROUPES_DEPENSES.map(g => {
    const m = g.cats.reduce((s, c) => s + (parCat[c] || 0), 0);
    return `<div class="rapport-card dep-groupe dep-groupe-${g.cle}"><h3><i class="fas fa-${g.icon}"></i> ${escapeHtml(g.label)}</h3>
      <div class="kpi-value-big">${fmt(m)}</div><div class="kpi-label-sm">${total ? Math.round((m * 100) / total) : 0} % des dépenses</div></div>`;
  }).join('');

  const tbody = document.getElementById('depenses-tbody');
  if (state.depenses.length === 0) {
    tbody.innerHTML = `<tr><td colspan="7" style="text-align:center;color:var(--gray);padding:24px">${t('depenses.aucune')}</td></tr>`;
    return;
  }
  const detailLignes = (d) => (d.lignes?.length
    ? `<details class="dep-lignes-resume"><summary>${d.lignes.length} produit${d.lignes.length > 1 ? 's' : ''}</summary>${d.lignes.map(l =>
      `<div>${escapeHtml(l.article)} — ${String(l.quantite).replace('.', ',')} ${escapeHtml(l.unite)} × ${fmt(l.prixUnitaire)} = <b>${fmt(l.montant)}</b></div>`).join('')}</details>`
    : '');
  tbody.innerHTML = state.depenses.map(d => `
    <tr>
      <td data-label="${t('common.date')}" style="font-size:.82rem">${fmtDateOnly(d.date)}</td>
      <td data-label="${t('depenses.th_libelle')}"><strong>${escapeHtml(d.libelle)}</strong>${d.fournisseur ? `<div style="font-size:.76rem;color:var(--gray)"><i class="fas fa-store"></i> ${escapeHtml(d.fournisseur)}</div>` : ''}${d.note ? `<div style="font-size:.76rem;color:var(--gray)">${escapeHtml(d.note)}</div>` : ''}${detailLignes(d)}</td>
      <td data-label="${t('depenses.th_categorie')}" style="font-size:.82rem"><i class="fas fa-${CAT_DEPENSE_INFO[d.categorie]?.icon || 'tag'}" style="color:var(--gray)"></i> ${escapeHtml(labelCategorieDepense(d.categorie))}</td>
      <td data-label="${t('depenses.th_montant')}"><strong>${fmt(d.montant)}</strong></td>
      <td data-label="${t('depenses.th_paiement')}" style="font-size:.82rem;color:var(--gray)">${escapeHtml(labelModePaiement(d.modePaiement))}</td>
      <td data-label="${t('depenses.th_auteur')}" style="font-size:.82rem;color:var(--gray)">${escapeHtml(d.createdByNom || d.createdBy || '')}</td>
      <td data-label="${t('common.actions')}">${admin ? `
        <button class="btn btn-secondary btn-sm" onclick="openEditDepense('${d.id}')" title="${t('depenses.modifier')}"><i class="fas fa-edit"></i></button>
        <button class="btn btn-secondary btn-sm" onclick="voirHistoriqueDepense('${d.id}')" title="${t('depenses.historique')}"><i class="fas fa-history"></i></button>
        <button class="btn btn-danger btn-sm" onclick="supprimerDepense('${d.id}')" title="${t('depenses.supprimer')}"><i class="fas fa-trash"></i></button>` : ''}
      </td>
    </tr>`).join('');
}

// ── Formulaire : catégorie en tuiles, détail des achats en lignes ──
// Produits et fournisseurs déjà saisis : proposés pendant la frappe (mêmes noms d'une fois sur
// l'autre = prix comparables dans la page Rentabilité).
async function chargerSuggestionsDepense() {
  const now = Date.now();
  if (state.depSuggestions && now - state.depSuggestionsAt < 5 * 60_000) return state.depSuggestions;
  const s = await api('/api/depenses/articles');
  if (s) { state.depSuggestions = s; state.depSuggestionsAt = now; }
  const sugg = state.depSuggestions || { articles: [], fournisseurs: [] };
  document.getElementById('dep-articles-liste').innerHTML = sugg.articles.map(a => `<option value="${escapeHtml(a.article)}">`).join('');
  document.getElementById('dep-fournisseurs-liste').innerHTML = sugg.fournisseurs.map(f => `<option value="${escapeHtml(f)}">`).join('');
  return sugg;
}

function choisirCategorieDepense(cat) {
  document.getElementById('dep-categorie').value = cat;
  document.querySelectorAll('#dep-cats .dep-cat').forEach(b => b.classList.toggle('active', b.dataset.cat === cat));
  const info = CAT_DEPENSE_INFO[cat] || {};
  document.getElementById('dep-cat-exemple').innerHTML = `<i class="fas fa-lightbulb"></i> ${escapeHtml(info.exemples || '')}`;
  // Détail proposé d'office pour le marché, les emballages et l'hygiène (sauf s'il y a déjà des lignes).
  const avecDetail = document.getElementById('dep-avec-detail');
  if (!document.querySelectorAll('#dep-lignes tr').length) {
    avecDetail.checked = Boolean(info.detail);
    syncDetailDepense();
  }
}

function ligneDepenseHtml(l = {}) {
  const v = (x) => (x === undefined || x === null ? '' : escapeHtml(String(x)));
  return `<tr>
    <td><input type="text" class="dl-article" list="dep-articles-liste" maxlength="60" value="${v(l.article)}" placeholder="Ex. Tomate"></td>
    <td><input type="text" class="dl-qte" inputmode="decimal" value="${v(l.quantite ?? 1)}"></td>
    <td><input type="text" class="dl-unite" list="dep-unites-liste" maxlength="15" value="${v(l.unite || 'kg')}"></td>
    <td><input type="number" class="dl-prix" min="0" step="1" inputmode="numeric" value="${v(l.prixUnitaire)}"></td>
    <td class="n dl-montant">—</td>
    <td><button type="button" class="btn btn-secondary btn-sm dl-suppr" title="Retirer"><i class="fas fa-times"></i></button></td>
  </tr>`;
}

function ajouterLigneDepense(l) {
  document.getElementById('dep-lignes').insertAdjacentHTML('beforeend', ligneDepenseHtml(l));
  recalculerDepense();
}

const nombreSaisi = (v) => Number(String(v || '').replace(',', '.').trim());

function lignesDepenseSaisies() {
  return [...document.querySelectorAll('#dep-lignes tr')].map(tr => ({
    article: tr.querySelector('.dl-article').value.trim(),
    quantite: tr.querySelector('.dl-qte').value.trim(),
    unite: tr.querySelector('.dl-unite').value.trim(),
    prixUnitaire: tr.querySelector('.dl-prix').value.trim(),
  })).filter(l => l.article || l.prixUnitaire !== '');
}

function recalculerDepense() {
  let total = 0;
  document.querySelectorAll('#dep-lignes tr').forEach(tr => {
    const m = Math.round(nombreSaisi(tr.querySelector('.dl-qte').value) * nombreSaisi(tr.querySelector('.dl-prix').value));
    tr.querySelector('.dl-montant').textContent = Number.isFinite(m) && m > 0 ? fmt(m) : '—';
    if (Number.isFinite(m)) total += m;
  });
  const detail = document.getElementById('dep-avec-detail').checked;
  const montant = document.getElementById('dep-montant');
  if (detail && lignesDepenseSaisies().some(l => l.article)) {
    montant.value = total || '';
    montant.readOnly = true;
    document.getElementById('dep-montant-auto').style.display = '';
  } else {
    montant.readOnly = false;
    document.getElementById('dep-montant-auto').style.display = 'none';
  }
}

function syncDetailDepense() {
  const detail = document.getElementById('dep-avec-detail').checked;
  document.getElementById('dep-detail').style.display = detail ? '' : 'none';
  if (detail && !document.querySelectorAll('#dep-lignes tr').length) {
    for (let i = 0; i < 3; i++) ajouterLigneDepense();
  }
  recalculerDepense();
}

function remplirFormDepense(d) {
  document.getElementById('dep-cats').innerHTML = CATEGORIES_DEPENSES.map(c =>
    `<button type="button" class="dep-cat" data-cat="${c}"><i class="fas fa-${CAT_DEPENSE_INFO[c]?.icon || 'tag'}"></i><span>${escapeHtml(labelCategorieDepense(c))}</span></button>`).join('');
  document.getElementById('dep-id').value        = d?.id || '';
  document.getElementById('dep-date').value      = d?.date || today();
  document.getElementById('dep-date').max        = today();
  if (!depEstAdmin()) document.getElementById('dep-date').min = decalerJour(today(), -1);
  document.getElementById('dep-libelle').value   = d?.libelle || '';
  document.getElementById('dep-montant').value   = d?.montant ?? '';
  document.getElementById('dep-mode').value      = d?.modePaiement || 'especes';
  document.getElementById('dep-note').value      = d?.note || '';
  document.getElementById('dep-fournisseur').value = d?.fournisseur || '';
  document.getElementById('dep-devise').textContent = SITE.currency.label;
  document.getElementById('modal-depense-title').textContent = d ? t('depenses.modifier') : t('depenses.nouvelle');
  document.getElementById('dep-lignes').innerHTML = '';
  (d?.lignes || []).forEach(l => ajouterLigneDepense(l));
  document.getElementById('dep-avec-detail').checked = Boolean(d?.lignes?.length);
  choisirCategorieDepense(d?.categorie || 'marche-vivres');
  syncDetailDepense();
  chargerSuggestionsDepense();
}

function openNewDepense() { remplirFormDepense(null); openModal('depense'); }

window.openEditDepense = (id) => {
  const d = (state.depenses || []).find(x => x.id === id);
  if (!d) return;
  remplirFormDepense(d);
  openModal('depense');
};

async function saveDepense() {
  const id = document.getElementById('dep-id').value;
  const categorie = document.getElementById('dep-categorie').value;
  const detail = document.getElementById('dep-avec-detail').checked;
  const lignes = detail ? lignesDepenseSaisies() : [];
  if (lignes.some(l => !l.article)) { toast('Chaque ligne doit avoir un produit (ou videz la ligne)', 'warning'); return; }
  if (lignes.some(l => !(nombreSaisi(l.quantite) > 0) || l.prixUnitaire === '')) { toast('Indiquez la quantité et le prix de chaque produit', 'warning'); return; }
  let libelle = document.getElementById('dep-libelle').value.trim();
  // Libellé laissé vide : « Marché / vivres — Tomate, Poisson… » pour que la liste reste lisible.
  if (!libelle) {
    libelle = labelCategorieDepense(categorie) + (lignes.length ? ` — ${lignes.slice(0, 3).map(l => l.article).join(', ')}${lignes.length > 3 ? '…' : ''}` : '');
  }
  const body = {
    date:         document.getElementById('dep-date').value,
    libelle:      libelle.slice(0, 120),
    categorie,
    montant:      Number(document.getElementById('dep-montant').value),
    modePaiement: document.getElementById('dep-mode').value,
    note:         document.getElementById('dep-note').value.trim(),
    fournisseur:  document.getElementById('dep-fournisseur').value.trim(),
    lignes:       lignes.length ? lignes : null,
  };
  if (!(body.montant > 0) || !body.date) { toast(t('depenses.champs_requis'), 'warning'); return; }

  showLoader();
  const res = await apiEcriture(id ? `/api/depenses/${id}` : '/api/depenses', {
    method: id ? 'PUT' : 'POST', body: JSON.stringify(body),
  });
  hideLoader();
  if (res?.queued) { closeModal('depense'); return; }
  if (!res?.id) { toast(res?.error || t('common.error'), 'error'); return; }
  toast(id ? t('depenses.modifiee') : t('depenses.creee'), 'success');
  state.depSuggestionsAt = 0; // nouveaux produits proposés dès la prochaine saisie
  closeModal('depense');
  loadDepenses();
}

window.supprimerDepense = async (id) => {
  const d = (state.depenses || []).find(x => x.id === id);
  if (!d) return;
  const ok = await confirmDialog(t('depenses.supprimer_confirm', { libelle: d.libelle, montant: fmt(d.montant) }), { danger: true });
  if (!ok) return;
  const res = await api(`/api/depenses/${id}`, { method: 'DELETE' });
  if (!res?.message) { toast(res?.error || t('common.error'), 'error'); return; }
  toast(t('depenses.supprimee'), 'warning');
  loadDepenses();
};

window.voirHistoriqueDepense = (id) => {
  const d = (state.depenses || []).find(x => x.id === id);
  if (!d) return;
  const champ = (k) => ({ fournisseur: 'Fournisseur', lignes: 'Détail des achats' }[k] || t(`depenses.champ_${k}`));
  const valeur = (k, v) => v === null || v === undefined || v === '' ? '—'
    : k === 'montant' ? fmt(v) : k === 'categorie' ? labelCategorieDepense(v)
    : k === 'modePaiement' ? labelModePaiement(v) : k === 'date' ? fmtDateOnly(v)
    : k === 'lignes' ? (v.length ? v.map(l => `${l.article} ${l.quantite} ${l.unite} × ${l.prixUnitaire}`).join(' ; ') : '—') : v;
  const lignes = (d.historique || []).map(h => {
    const modifs = Object.entries(h.modifies || {}).map(([k, m]) =>
      `<div style="font-size:.8rem;color:var(--gray)">${escapeHtml(champ(k))} : ${escapeHtml(String(valeur(k, m.avant)))} → <strong>${escapeHtml(String(valeur(k, m.apres)))}</strong></div>`).join('');
    return `<div style="padding:8px 0;border-bottom:1px solid var(--border)">
      <strong>${escapeHtml(t(`depenses.action_${h.action}`))}</strong> — ${escapeHtml(h.parNom || h.par)} · ${fmtDate(h.at)}${modifs}</div>`;
  }).join('') || `<p style="color:var(--gray)">${t('rapports.aucune_donnee')}</p>`;
  document.getElementById('modal-detail-titre').textContent = t('depenses.historique_titre', { libelle: d.libelle });
  document.getElementById('modal-detail-body').innerHTML = lignes;
  openModal('detail-commande');
};

document.getElementById('dep-cats')?.addEventListener('click', (e) => {
  const b = e.target.closest('.dep-cat');
  if (b) choisirCategorieDepense(b.dataset.cat);
});
document.getElementById('dep-avec-detail')?.addEventListener('change', syncDetailDepense);
document.getElementById('btn-dep-ligne')?.addEventListener('click', () => ajouterLigneDepense());
document.getElementById('dep-lignes')?.addEventListener('input', (e) => {
  // Produit déjà acheté : on reprend son unité et son dernier prix (modifiables).
  if (e.target.classList.contains('dl-article')) {
    const a = (state.depSuggestions?.articles || []).find(x => x.article.toLowerCase() === e.target.value.trim().toLowerCase());
    const tr = e.target.closest('tr');
    if (a && tr) {
      tr.querySelector('.dl-unite').value = a.unite || tr.querySelector('.dl-unite').value;
      if (!tr.querySelector('.dl-prix').value) tr.querySelector('.dl-prix').value = a.dernierPrix ?? '';
    }
  }
  recalculerDepense();
});
document.getElementById('dep-lignes')?.addEventListener('click', (e) => {
  const b = e.target.closest('.dl-suppr');
  if (!b) return;
  b.closest('tr').remove();
  recalculerDepense();
});

// ─── RENTABILITÉ (admin) ───────────────────────────────
// Données calculées par le serveur (server/utils/rentabilite.js) : cette partie ne fait que
// les afficher, les exporter (Excel, PDF) et régler les prix d'achat des boissons.
const GROUPE_LIBELLE = { nourriture: 'Nourriture', boissons: 'Boissons', 'frais-generaux': 'Frais généraux', personnel: 'Personnel' };
const rtN = (v) => Number(v || 0).toLocaleString(SITE.currency.locale);
const rtPct = (v) => (v === null || v === undefined ? '—' : `${String(v).replace('.', ',')} %`);
const rtBarre = (part, max, classe = '') => `<div class="rt-barre ${classe}"><span style="width:${max > 0 ? Math.max(0, Math.min(100, (part * 100) / max)) : 0}%"></span></div>`;

function plageRentabilite(cle) {
  const auj = today();
  if (cle === 'hier') { const h = decalerJour(auj, -1); return [h, h]; }
  if (cle === 'semaine') return [plagePeriode('semaine', auj)[0], auj];
  if (cle === 'mois') return [plagePeriode('mois', auj)[0], auj];
  if (cle === 'mois-dernier') return plagePeriode('mois', decalerJour(plagePeriode('mois', auj)[0], -1));
  return [auj, auj];
}

function initRentabilite() {
  const d = document.getElementById('rt-debut');
  const f = document.getElementById('rt-fin');
  if (!d.value || !f.value) { [d.value, f.value] = plageRentabilite('mois'); }
  d.max = today(); f.max = today();
  loadRentabilite();
}

async function loadRentabilite() {
  const debut = document.getElementById('rt-debut').value;
  const fin = document.getElementById('rt-fin').value;
  if (!debut || !fin || debut > fin) { toast('Choisissez une période valide', 'warning'); return; }
  document.querySelectorAll('#rt-raccourcis button').forEach(b => {
    const [a, z] = plageRentabilite(b.dataset.rtPeriode);
    b.classList.toggle('active', a === debut && z === fin);
  });
  showLoader();
  const r = await api(`/api/rentabilite?debut=${debut}&fin=${fin}`);
  hideLoader();
  if (!r) { toast(t('common.error'), 'error'); return; }
  state.rentabilite = r;
  renderRentabilite(r);
}

function rtKpi(titre, valeur, sous, icone, couleur, classeValeur = '') {
  return `<div class="rt-kpi rt-${couleur}"><div class="rt-kpi-icone"><i class="fas fa-${icone}"></i></div>
    <div><div class="rt-kpi-titre">${escapeHtml(titre)}</div><div class="rt-kpi-valeur ${classeValeur}">${valeur}</div>
    <div class="rt-kpi-sous">${sous}</div></div></div>`;
}

function rtSection(titre, icone, contenu, aide = '') {
  return `<h2 class="rapport-section-title"><i class="fas fa-${icone}"></i> ${escapeHtml(titre)}</h2>
    ${aide ? `<p class="rapport-section-hint">${aide}</p>` : ''}${contenu}`;
}

function renderRentabilite(r) {
  const e = escapeHtml;
  const dev = e(SITE.currency.label);
  const out = [];
  const periode = r.debut === r.fin ? fmtDateOnly(r.debut) : `du ${fmtDateOnly(r.debut)} au ${fmtDateOnly(r.fin)}`;
  out.push(`<p class="rt-periode-titre"><i class="fas fa-calendar-alt"></i> ${e(periode)} · montants en ${dev}</p>`);

  // 1. Chiffres clés
  const c = r.compte;
  const benef = c.resultat >= 0;
  const totalRecettes = r.recettes.nourriture + r.recettes.boissons;
  out.push(`<div class="rt-kpis">
    ${rtKpi('Recettes encaissées', fmt(r.recettes.total), `${r.recettes.nbVentes} facture(s) payée(s)${r.recettes.nonEncaisse ? ` · <b>${fmt(r.recettes.nonEncaisse)}</b> pas encore payées` : ''}`, 'money-bill-wave', 'vert')}
    ${rtKpi('Dépenses', fmt(r.depenses.total), `${r.depenses.nb} dépense(s) saisie(s)`, 'wallet', 'orange')}
    ${rtKpi(benef ? 'Bénéfice' : 'Perte', fmt(c.resultat), c.resultatPct !== null ? `${rtPct(c.resultatPct)} des recettes` : 'aucune recette', 'balance-scale', benef ? 'vert' : 'rouge', benef ? 'positif' : 'negatif')}
    ${rtKpi('Marge brute', rtPct(c.margeBrutePct), 'ce qui reste après marché et achats de boissons', 'percentage', 'bleu')}
  </div>
  <div class="rt-repartition">
    <div class="rt-repartition-barre">
      <span class="rt-nourriture" style="width:${totalRecettes ? (r.recettes.nourriture * 100) / totalRecettes : 50}%"></span>
      <span class="rt-boissons" style="width:${totalRecettes ? (r.recettes.boissons * 100) / totalRecettes : 50}%"></span>
    </div>
    <div class="rt-repartition-legende">
      <span><i class="rt-pastille rt-nourriture"></i> Nourriture <b>${fmt(r.recettes.nourriture)}</b> (${rtPct(totalRecettes ? Math.round((r.recettes.nourriture * 1000) / totalRecettes) / 10 : null)})</span>
      <span><i class="rt-pastille rt-boissons"></i> Boissons <b>${fmt(r.recettes.boissons)}</b> (${rtPct(totalRecettes ? Math.round((r.recettes.boissons * 1000) / totalRecettes) / 10 : null)})</span>
      ${r.recettes.remises ? `<span>Remises <b>${fmt(r.recettes.remises)}</b></span>` : ''}
    </div>
  </div>`);

  // 2. Pistes d'économie (en haut : c'est ce qu'il faut lire en premier)
  const icones = { alerte: 'exclamation-triangle', attention: 'search-dollar', info: 'info-circle' };
  out.push(rtSection('Pistes d\'économie et points à vérifier', 'lightbulb', r.pistes.length
    ? `<div class="rt-pistes">${r.pistes.map(p => `<div class="rt-piste rt-piste-${p.niveau}"><i class="fas fa-${icones[p.niveau]}"></i>
        <div><div class="rt-piste-titre">${e(p.titre)}</div><div class="rt-piste-texte">${e(p.texte)}</div></div>
        ${p.montant ? `<div class="rt-piste-montant">${fmt(p.montant)}</div>` : ''}</div>`).join('')}</div>`
    : '<div class="rt-vide"><i class="fas fa-check-circle"></i> Rien de particulier à signaler sur cette période.</div>'));

  // 3. Compte de résultat
  const maxC = Math.max(r.recettes.total, r.depenses.total, 1);
  const fg = r.depenses.parCategorie.filter(x => x.groupe === 'frais-generaux');
  const ligneC = (label, montant, classe = '', detail = '') => `<tr class="${classe}"><td>${label}</td><td class="n">${rtN(montant)}</td>
    <td class="n rt-gris">${rtPct(r.recettes.total ? Math.round((Math.abs(montant) * 1000) / r.recettes.total) / 10 : null)}</td><td class="rt-col-barre">${rtBarre(Math.abs(montant), maxC, montant < 0 ? 'rt-barre-neg' : '')}</td></tr>${detail}`;
  out.push(rtSection('Le compte de la période', 'file-invoice-dollar', `<div class="table-wrapper"><table class="data-table compact-table rt-compte">
    <thead><tr><th></th><th class="n">Montant</th><th class="n">% des recettes</th><th></th></tr></thead><tbody>
    ${ligneC('Recettes nourriture', r.recettes.nourriture)}
    ${ligneC('Recettes boissons', r.recettes.boissons)}
    ${r.recettes.remises ? ligneC('Remises accordées', r.recettes.remises) : ''}
    ${ligneC('<b>= Recettes encaissées</b>', r.recettes.total, 'rt-total')}
    ${ligneC('− Marché vivrier (nourriture)', -c.marcheVivrier)}
    ${ligneC('− Achats de boissons payés', -c.achatsBoissons)}
    ${ligneC('<b>= Marge brute</b>', c.margeBrute, 'rt-total')}
    ${ligneC('− Frais généraux', -c.fraisGeneraux, '', fg.map(x => `<tr class="rt-sous"><td>${e(labelCategorieDepense(x.categorie))}</td><td class="n">${rtN(-x.montant)}</td><td class="n rt-gris">${rtPct(x.pctRecettes)}</td><td></td></tr>`).join(''))}
    ${ligneC('− Personnel (salaires)', -c.personnel)}
    ${ligneC(`<b>= ${benef ? 'Bénéfice' : 'Perte'}</b>`, c.resultat, `rt-total ${benef ? 'rt-pos' : 'rt-neg'}`)}
    </tbody></table></div>`, 'Mêmes chiffres que le bilan de la page Rapports : factures payées − toutes les dépenses de la période.'));

  // 4. Nourriture / Boissons côte à côte
  const n = r.nourriture;
  const b = r.boissons;
  const [repBas, repHaut] = r.reperes.coutNourriturePct;
  const jaugeClasse = n.coutPct === null ? '' : n.coutPct > repHaut ? 'rt-rouge' : n.coutPct > repBas ? 'rt-orange' : 'rt-vert';
  out.push(rtSection('Rentabilité nourriture et boissons', 'utensils', `<div class="rt-duo">
    <div class="rt-carte">
      <h3><i class="fas fa-drumstick-bite"></i> Nourriture</h3>
      <table class="rt-mini"><tr><td>Recettes des plats</td><td class="n">${fmt(n.ca)}</td></tr>
        <tr><td>− Marché vivrier</td><td class="n">${fmt(n.coutMarche)}</td></tr>
        <tr class="rt-total"><td>= Ce que rapporte la nourriture</td><td class="n ${n.marge >= 0 ? 'positif' : 'negatif'}">${fmt(n.marge)}</td></tr></table>
      <div class="rt-jauge-titre">Coût matière : <b class="${jaugeClasse}">${rtPct(n.coutPct)}</b> <span class="rt-gris">(repère ${repBas} à ${repHaut} %)</span></div>
      <div class="rt-jauge"><span class="${jaugeClasse}" style="width:${Math.min(100, n.coutPct || 0)}%"></span><i style="left:${repBas}%"></i><i style="left:${repHaut}%"></i></div>
      <p class="rt-note">Pour 100 F de plats vendus, le marché a coûté ${n.coutPct === null ? '—' : `${Math.round(n.coutPct)} F`}.${n.joursVenteSansMarche && n.coutMarche ? ` ${n.joursVenteSansMarche} jour(s) de vente sans achat au marché saisi : normal si le marché sert plusieurs jours.` : ''}</p>
    </div>
    <div class="rt-carte">
      <h3><i class="fas fa-wine-bottle"></i> Boissons</h3>
      <table class="rt-mini"><tr><td>Recettes des boissons</td><td class="n">${fmt(b.ca)}</td></tr>
        <tr><td>− Prix d'achat des bouteilles vendues</td><td class="n">${fmt(b.cout)}</td></tr>
        <tr class="rt-total"><td>= Ce que rapportent les boissons</td><td class="n ${b.marge >= 0 ? 'positif' : 'negatif'}">${fmt(b.marge)}</td></tr></table>
      <div class="rt-jauge-titre">Marge sur les boissons : <b>${rtPct(b.margePct)}</b></div>
      <p class="rt-note">Achats de boissons payés sur la période : <b>${fmt(b.achatsPayes)}</b> (trésorerie : du stock acheté n'est pas forcément vendu).</p>
      ${b.caSansCout ? `<p class="rt-avert"><i class="fas fa-exclamation-circle"></i> ${fmt(b.caSansCout)} de ventes sans prix d'achat connu (non comptées dans la marge). <a href="#" onclick="ouvrirPrixAchat(true);return false">Renseigner les prix</a></p>` : ''}
    </div></div>`));

  // 5. Boissons par type
  const typesB = b.types;
  out.push(rtSection('Boissons par type : eau, jus, sucreries, bière, vin…', 'glass-cheers', typesB.length ? `<div class="table-wrapper"><table class="data-table compact-table rt-types">
    <thead><tr><th>Type</th><th class="n">Vendues</th><th class="n">Recettes</th><th class="n">Coût d'achat</th><th class="n">Marge</th><th class="n">Marge %</th><th class="n">Part des recettes boissons</th></tr></thead>
    <tbody>${typesB.map(ty => `<tr>
      <td><details><summary><b>${e(labelTypeBoisson(ty.type))}</b> <span class="rt-gris">(${ty.articles.length})</span></summary>
        <table class="rt-articles"><tr><th>Boisson</th><th class="n">Qté</th><th class="n">Recettes</th><th class="n">Prix achat</th><th class="n">Marge</th></tr>
        ${ty.articles.map(a => `<tr><td>${e(a.nom)}</td><td class="n">${rtN(a.quantite)}</td><td class="n">${rtN(a.ca)}</td>
          <td class="n">${a.prixAchat === null ? '<span class="rt-manque">?</span>' : rtN(a.prixAchat)}</td><td class="n">${a.marge === null ? '—' : `${rtN(a.marge)} <span class="rt-gris">(${rtPct(a.margePct)})</span>`}</td></tr>`).join('')}</table></details></td>
      <td class="n">${rtN(ty.quantite)}</td><td class="n">${rtN(ty.ca)}</td>
      <td class="n">${rtN(ty.cout)}${ty.caSansCout ? ' <span class="rt-manque" title="Une partie des ventes sans prix d\'achat">*</span>' : ''}</td>
      <td class="n"><b>${rtN(ty.marge)}</b></td><td class="n">${rtPct(ty.margePct)}</td>
      <td class="n">${rtPct(ty.partCa)} ${rtBarre(ty.ca, b.ca)}</td></tr>`).join('')}</tbody>
    <tfoot><tr><td>Total</td><td class="n">${rtN(typesB.reduce((s, x) => s + x.quantite, 0))}</td><td class="n">${rtN(b.ca)}</td><td class="n">${rtN(b.cout)}</td><td class="n">${rtN(b.marge)}</td><td class="n">${rtPct(b.margePct)}</td><td></td></tr></tfoot>
    </table></div>${b.caSansCout ? '<p class="rapport-section-hint">* Une partie des ventes de ce type n\'a pas de prix d\'achat : sa marge n\'est calculée que sur les boissons dont le coût est connu.</p>' : ''}`
    : '<div class="rt-vide">Aucune boisson vendue sur la période.</div>'));

  // 6. Valeur du stock de boissons par type
  if (r.stock?.parType?.length) {
    const st = r.stock;
    out.push(rtSection(`Stock de boissons au ${fmtDateOnly(r.fin)} : ce qu'il vaut`, 'boxes', `<div class="table-wrapper"><table class="data-table compact-table">
      <thead><tr><th>Type</th><th class="n">Bouteilles</th><th class="n">Valeur au prix d'achat</th><th class="n">Valeur au prix de vente</th><th class="n">Marge à réaliser</th></tr></thead>
      <tbody>${st.parType.filter(p => p.bouteilles).map(p => `<tr><td>${e(labelTypeBoisson(p.type))}</td><td class="n">${rtN(p.bouteilles)}</td>
        <td class="n">${rtN(p.valeurAchat)}${p.sansPrixAchat ? ` <span class="rt-manque" title="${p.sansPrixAchat} boisson(s) sans prix d'achat">*</span>` : ''}</td>
        <td class="n">${rtN(p.valeurStock)}</td><td class="n">${rtN(p.valeurStock - p.valeurAchat)}</td></tr>`).join('')}</tbody>
      <tfoot><tr><td>Total</td><td class="n">${rtN(st.totaux.bouteillesEnStock)}</td><td class="n">${rtN(st.totaux.valeurAchat)}</td><td class="n">${rtN(st.totaux.valeurStock)}</td><td class="n">${rtN(st.totaux.valeurStock - st.totaux.valeurAchat)}</td></tr></tfoot>
      </table></div>`, 'D\'après les entrées, sorties et comptages de la page Stock boissons.' + (st.totaux.sansPrixAchat ? ` * ${st.totaux.sansPrixAchat} boisson(s) en stock sans prix d'achat.` : '')));
  }

  // 7. Où va l'argent
  const deps = r.depenses.parCategorie;
  const maxDep = Math.max(...deps.map(x => x.montant), 1);
  out.push(rtSection('Où va l\'argent : les dépenses par poste', 'wallet', deps.length ? `<div class="table-wrapper"><table class="data-table compact-table rt-postes">
    <thead><tr><th>Poste</th><th>Famille</th><th class="n">Montant</th><th class="n">% des dépenses</th><th class="n">% des recettes</th><th></th></tr></thead>
    <tbody>${deps.map(x => `<tr><td><i class="fas fa-${CAT_DEPENSE_INFO[x.categorie]?.icon || 'tag'} rt-gris"></i> ${e(labelCategorieDepense(x.categorie))} <span class="rt-gris">(${x.nb})</span></td>
      <td class="rt-gris">${e(GROUPE_LIBELLE[x.groupe] || x.groupe)}</td><td class="n"><b>${rtN(x.montant)}</b></td>
      <td class="n">${rtPct(x.pctDepenses)}</td><td class="n">${rtPct(x.pctRecettes)}</td><td class="rt-col-barre">${rtBarre(x.montant, maxDep, 'rt-barre-dep')}</td></tr>`).join('')}</tbody>
    <tfoot><tr><td colspan="2">Total</td><td class="n">${rtN(r.depenses.total)}</td><td class="n">100 %</td><td class="n">${rtPct(r.recettes.total ? Math.round((r.depenses.total * 1000) / r.recettes.total) / 10 : null)}</td><td></td></tr></tfoot>
    </table></div>` : '<div class="rt-vide">Aucune dépense saisie sur la période.</div>'));

  // 8. Achats détaillés
  const ach = r.achats;
  const nonDet = Object.entries(ach.nonDetaille || {}).filter(([cat]) => ['marche-vivres', 'emballages', 'hygiene-entretien'].includes(cat));
  out.push(rtSection('Achats détaillés : ce qui coûte le plus', 'shopping-basket', ach.articles.length ? `
    <div style="margin-bottom:8px"><input type="search" id="rt-achats-filtre" placeholder="Rechercher un produit" style="max-width:240px"></div>
    <div class="table-wrapper" style="max-height:480px;overflow:auto"><table class="data-table compact-table" id="rt-achats">
    <thead><tr><th>Produit</th><th class="n">Achats</th><th class="n">Quantité</th><th class="n">Total payé</th><th class="n">Prix moyen</th><th class="n">Moins cher</th><th class="n">Plus cher</th><th class="n">Dernier prix</th><th class="n">Écart</th><th class="n">Économie possible</th><th>Fournisseurs</th></tr></thead>
    <tbody>${ach.articles.map(a => `<tr data-nom="${e(a.article.toLowerCase())}"><td><b>${e(a.article)}</b> <span class="rt-gris">/ ${e(a.unite)}</span></td>
      <td class="n">${a.nbAchats}</td><td class="n">${String(a.quantite).replace('.', ',')} ${e(a.unite)}</td><td class="n"><b>${rtN(a.montant)}</b></td>
      <td class="n">${rtN(a.prixMoyen)}</td><td class="n">${rtN(a.prixMin)}</td><td class="n">${rtN(a.prixMax)}</td><td class="n">${rtN(a.dernierPrix)}</td>
      <td class="n ${a.ecartPct >= 15 ? 'rt-orange' : ''}">${a.nbAchats > 1 ? `${a.ecartPct} %` : '—'}</td>
      <td class="n">${a.economiePossible ? `<b class="rt-orange">${rtN(a.economiePossible)}</b>` : '—'}</td>
      <td class="rt-gris" style="font-size:.78rem">${e(a.fournisseurs.join(', '))}${a.meilleurFournisseur && a.fournisseurs.length > 1 ? `<br>meilleur prix : <b>${e(a.meilleurFournisseur)}</b>` : ''}</td></tr>`).join('')}</tbody>
    </table></div>` : '<div class="rt-vide">Aucun achat saisi avec le détail sur la période.</div>',
    `Les dépenses saisies avec le détail (produit, quantité, prix). « Économie possible » : ce qu'on aurait gagné en payant toujours le meilleur prix observé.${nonDet.length ? ` Sans détail : ${nonDet.map(([cat, m]) => `${labelCategorieDepense(cat)} ${fmt(m)}`).join(', ')}.` : ''}`));

  // 9. Nourriture par catégorie et plats qui rapportent le plus
  if (r.recettes.nourritureParCategorie.length) {
    out.push(rtSection('Recettes de la nourriture', 'concierge-bell', `<div class="rt-duo">
      <div class="table-wrapper"><table class="data-table compact-table"><thead><tr><th>Catégorie</th><th class="n">Vendus</th><th class="n">Recettes</th><th class="n">Part</th></tr></thead>
        <tbody>${r.recettes.nourritureParCategorie.map(x => `<tr><td>${e(x.categorie)}</td><td class="n">${rtN(x.quantite)}</td><td class="n">${rtN(x.ca)}</td><td class="n">${rtPct(r.recettes.nourriture ? Math.round((x.ca * 1000) / r.recettes.nourriture) / 10 : null)}</td></tr>`).join('')}</tbody></table></div>
      <div class="table-wrapper"><table class="data-table compact-table"><thead><tr><th>Les 10 plats qui rapportent le plus</th><th class="n">Vendus</th><th class="n">Recettes</th></tr></thead>
        <tbody>${r.recettes.platsVendus.slice(0, 10).map(x => `<tr><td>${e(x.nom)}</td><td class="n">${rtN(x.quantite)}</td><td class="n">${rtN(x.ca)}</td></tr>`).join('')}</tbody></table></div>
    </div>`));
  }

  // 10. Jour par jour
  const typesJour = TYPES_BOISSON.filter(ty => r.parJour.some(j => j.parType[ty]));
  const somme = (f) => r.parJour.reduce((s, j) => s + f(j), 0);
  out.push(rtSection('Jour par jour : recettes, dépenses, versements', 'calendar-day', `<div class="table-wrapper" style="overflow-x:auto;max-height:520px;overflow-y:auto"><table class="data-table compact-table rt-jours">
    <thead><tr><th>Date</th><th class="n">Nourriture</th><th class="n">Boissons</th><th class="n">Recettes du jour</th><th class="n">dont espèces</th><th class="n">Dépenses</th><th class="n">Versé en banque</th><th title="Recettes déjà couvertes par un versement">Versé ?</th>
      ${typesJour.map(ty => `<th class="n rt-type-col">${e(labelTypeBoisson(ty))}</th>`).join('')}</tr></thead>
    <tbody>${r.parJour.map(j => `<tr class="${j.total || j.depenses || j.verse ? '' : 'rt-jour-vide'}"><td>${e(fmtDateOnly(j.date))}</td><td class="n">${rtN(j.nourriture)}</td><td class="n">${rtN(j.boissons)}</td>
      <td class="n"><b>${rtN(j.total)}</b></td><td class="n">${rtN(j.especes)}</td><td class="n">${rtN(j.depenses)}</td>
      <td class="n">${j.verse ? `${rtN(j.verse)}<div class="rt-gris" style="font-size:.72rem">${e(j.versements.map(v => v.reference).join(', '))}</div>` : ''}</td>
      <td style="text-align:center">${j.total ? (j.couvertParVersement ? '<i class="fas fa-check-circle rt-vert" title="Recettes couvertes par un versement"></i>' : '<i class="fas fa-hourglass-half rt-gris" title="Pas encore couvert par un versement"></i>') : ''}</td>
      ${typesJour.map(ty => `<td class="n rt-type-col">${j.parType[ty] ? rtN(j.parType[ty]) : ''}</td>`).join('')}</tr>`).join('')}</tbody>
    <tfoot><tr><td>Total</td><td class="n">${rtN(somme(j => j.nourriture))}</td><td class="n">${rtN(somme(j => j.boissons))}</td><td class="n">${rtN(somme(j => j.total))}</td><td class="n">${rtN(somme(j => j.especes))}</td><td class="n">${rtN(somme(j => j.depenses))}</td><td class="n">${rtN(somme(j => j.verse))}</td><td></td>
      ${typesJour.map(ty => `<td class="n rt-type-col">${rtN(somme(j => j.parType[ty] || 0))}</td>`).join('')}</tr></tfoot>
    </table></div>`, 'À droite, les recettes boissons du jour par type (eau, jus, sucreries…).'));

  // 11. Versements et caisse
  const vs = r.versements;
  const ca = r.caisse;
  out.push(rtSection('Versements en banque et argent liquide', 'university', `
    <div class="rt-caisse">
      <div><span>Espèces encaissées</span><b>${fmt(ca.especesEncaissees)}</b></div>
      <div><span>− Dépenses payées en espèces</span><b>${fmt(ca.depensesEspeces)}</b></div>
      <div><span>− Versé en banque (${vs.nb})</span><b>${fmt(ca.verse)}</b></div>
      <div class="rt-total"><span>= Espèces qui devraient être en caisse</span><b class="${ca.resteTheorique < 0 ? 'negatif' : ''}">${fmt(ca.resteTheorique)}</b></div>
    </div>
    ${vs.liste.length ? `<div class="table-wrapper" style="margin-top:12px"><table class="data-table compact-table">
      <thead><tr><th>Date du dépôt</th><th>N° bordereau</th><th>Banque</th><th class="n">Montant versé</th><th>Recettes couvertes</th><th class="n">Espèces de ces jours</th><th class="n">− Dépenses espèces</th><th class="n">Attendu</th><th class="n">Écart</th></tr></thead>
      <tbody>${vs.liste.map(v => `<tr><td>${e(fmtDateOnly(v.date))}</td><td><b>${e(v.reference)}</b></td><td>${e(v.banque)}</td><td class="n"><b>${rtN(v.montant)}</b></td>
        <td>${v.periodeDebut ? e(v.periodeDebut === v.periodeFin ? fmtDateOnly(v.periodeDebut) : `${fmtDateOnly(v.periodeDebut)} → ${fmtDateOnly(v.periodeFin)}`) : '<span class="rt-gris">non précisé</span>'}</td>
        <td class="n">${v.attendu === undefined ? '' : rtN(v.especesCouvertes)}</td><td class="n">${v.attendu === undefined ? '' : rtN(v.depensesEspecesCouvertes)}</td>
        <td class="n">${v.attendu === undefined ? '' : rtN(v.attendu)}</td>
        <td class="n">${v.ecart === undefined ? '' : `<b class="${v.ecart < 0 ? 'negatif' : v.ecart > 0 ? 'positif' : ''}">${v.ecart > 0 ? '+' : ''}${rtN(v.ecart)}</b>`}</td></tr>`).join('')}</tbody>
      <tfoot><tr><td colspan="3">Total versé</td><td class="n">${rtN(vs.total)}</td><td colspan="5"></td></tr></tfoot>
      </table></div>` : '<div class="rt-vide" style="margin-top:12px">Aucun versement enregistré sur la période. <a href="#" onclick="allerAuxVersements();return false">Enregistrer un versement</a></div>'}`,
    'Écart négatif = moins d\'argent versé que les espèces encaissées les jours couverts, moins les dépenses payées en espèces ces jours-là.'));

  document.getElementById('rt-contenu').innerHTML = out.join('');
  document.getElementById('rt-achats-filtre')?.addEventListener('input', (ev) => {
    const q = ev.target.value.trim().toLowerCase();
    document.querySelectorAll('#rt-achats tbody tr').forEach(tr => { tr.style.display = !q || tr.dataset.nom.includes(q) ? '' : 'none'; });
  });
}

// ── Export Excel (CSV) : toutes les sections, montants bruts pour qu'Excel puisse calculer ──
function exportRentabiliteCSV() {
  const r = state.rentabilite;
  if (!r) { toast('Affichez d\'abord une période', 'warning'); return; }
  const rows = [];
  const section = (titre) => { if (rows.length) rows.push([]); rows.push([titre.toUpperCase()]); };
  section('Rentabilité Cook Africa');
  rows.push(['Période', `${r.debut} → ${r.fin}`], ['Généré le', new Date().toLocaleString()], ['Devise', SITE.currency.label]);

  section('Compte de la période');
  const c = r.compte;
  [['Recettes nourriture', r.recettes.nourriture], ['Recettes boissons', r.recettes.boissons], ['Remises', r.recettes.remises],
    ['Recettes encaissées', r.recettes.total], ['Marché vivrier', c.marcheVivrier], ['Achats boissons payés', c.achatsBoissons],
    ['Marge brute', c.margeBrute], ['Frais généraux', c.fraisGeneraux], ['Personnel', c.personnel], ['Résultat', c.resultat],
    ['Factures pas encore payées', r.recettes.nonEncaisse]].forEach(l => rows.push(l));

  section('Nourriture');
  rows.push(['Recettes', r.nourriture.ca], ['Marché vivrier', r.nourriture.coutMarche], ['Marge', r.nourriture.marge], ['Coût matière %', r.nourriture.coutPct ?? '']);
  section('Boissons par type');
  rows.push(['Type', 'Vendues', 'Recettes', 'Coût d\'achat', 'Marge', 'Marge %', 'Recettes sans prix d\'achat']);
  r.boissons.types.forEach(ty => rows.push([labelTypeBoisson(ty.type), ty.quantite, ty.ca, ty.cout, ty.marge, ty.margePct ?? '', ty.caSansCout]));
  rows.push(['Total', r.boissons.types.reduce((s, x) => s + x.quantite, 0), r.boissons.ca, r.boissons.cout, r.boissons.marge, r.boissons.margePct ?? '', r.boissons.caSansCout]);
  section('Boissons vendues (détail)');
  rows.push(['Type', 'Boisson', 'Vendues', 'Recettes', 'Prix d\'achat', 'Coût', 'Marge']);
  r.boissons.types.forEach(ty => ty.articles.forEach(a => rows.push([labelTypeBoisson(ty.type), a.nom, a.quantite, a.ca, a.prixAchat ?? '', a.cout, a.marge ?? ''])));

  if (r.stock?.parType?.length) {
    section(`Stock de boissons au ${r.fin}`);
    rows.push(['Type', 'Bouteilles', 'Valeur au prix d\'achat', 'Valeur au prix de vente']);
    r.stock.parType.forEach(p => rows.push([labelTypeBoisson(p.type), p.bouteilles, p.valeurAchat, p.valeurStock]));
  }
  section('Dépenses par poste');
  rows.push(['Poste', 'Famille', 'Nombre', 'Montant', '% des dépenses', '% des recettes']);
  r.depenses.parCategorie.forEach(x => rows.push([labelCategorieDepense(x.categorie), GROUPE_LIBELLE[x.groupe] || x.groupe, x.nb, x.montant, x.pctDepenses ?? '', x.pctRecettes ?? '']));
  section('Achats détaillés');
  rows.push(['Produit', 'Unité', 'Achats', 'Quantité', 'Total payé', 'Prix moyen', 'Moins cher', 'Plus cher', 'Dernier prix', 'Écart %', 'Économie possible', 'Fournisseurs']);
  r.achats.articles.forEach(a => rows.push([a.article, a.unite, a.nbAchats, a.quantite, a.montant, a.prixMoyen, a.prixMin, a.prixMax, a.dernierPrix, a.ecartPct, a.economiePossible, a.fournisseurs.join(', ')]));
  section('Jour par jour');
  rows.push(['Date', 'Nourriture', ...TYPES_BOISSON.map(labelTypeBoisson), 'Total boissons', 'Remises', 'Recettes', 'dont espèces', 'Dépenses', 'Versé en banque', 'Bordereaux']);
  r.parJour.forEach(j => rows.push([j.date, j.nourriture, ...TYPES_BOISSON.map(ty => j.parType[ty] || 0), j.boissons, j.remises, j.total, j.especes, j.depenses, j.verse, j.versements.map(v => v.reference).join(', ')]));
  section('Versements');
  rows.push(['Date', 'N° bordereau', 'Banque', 'Montant', 'Recettes du', 'au', 'Espèces de ces jours', 'Dépenses espèces', 'Attendu', 'Écart', 'Note']);
  r.versements.liste.forEach(v => rows.push([v.date, v.reference, v.banque, v.montant, v.periodeDebut || '', v.periodeFin || '', v.especesCouvertes ?? '', v.depensesEspecesCouvertes ?? '', v.attendu ?? '', v.ecart ?? '', v.note]));
  rows.push([], ['Espèces encaissées', r.caisse.especesEncaissees], ['Dépenses payées en espèces', r.caisse.depensesEspeces], ['Versé en banque', r.caisse.verse], ['Espèces qui devraient être en caisse', r.caisse.resteTheorique]);
  section('Pistes d\'économie');
  r.pistes.forEach(p => rows.push([p.niveau, p.titre, p.texte, p.montant ?? '']));

  const cellule = (v) => typeof v === 'number' ? String(v) : `"${String(v ?? '').replace(/"/g, '""')}"`;
  const csv = rows.map(l => l.map(cellule).join(';')).join('\r\n');
  const url = URL.createObjectURL(new Blob(['﻿' + csv], { type: 'text/csv;charset=utf-8' }));
  const a = Object.assign(document.createElement('a'), { href: url, download: `rentabilite-cookafrica-${r.debut}_${r.fin}.csv` });
  a.click(); URL.revokeObjectURL(url);
}

// ── Export PDF : rapport A4 imprimable (« Enregistrer au format PDF » du navigateur) ──
function exportRentabilitePDF() {
  const r = state.rentabilite;
  if (!r) { toast('Affichez d\'abord une période', 'warning'); return; }
  const w = window.open('', '_blank');
  if (!w) { toast(t('export.pdf_popup_bloquee'), 'warning'); return; }
  const e = escapeHtml;
  const n = rtN;
  const c = r.compte;
  const periode = r.debut === r.fin ? fmtDateOnly(r.debut) : `${fmtDateOnly(r.debut)} au ${fmtDateOnly(r.fin)}`;
  const lc = (l, m, cl = '') => `<tr class="${cl}"><td>${l}</td><td class="n">${n(m)}</td><td class="n pct">${rtPct(r.recettes.total ? Math.round((Math.abs(m) * 1000) / r.recettes.total) / 10 : null)}</td></tr>`;
  const typesJour = TYPES_BOISSON.filter(ty => r.parJour.some(j => j.parType[ty]));
  const joursActifs = r.parJour.filter(j => j.total || j.depenses || j.verse);
  const html = `
    <div class="cols">
      <div><h2>1. Le compte</h2><table><tbody>
        ${lc('Recettes nourriture', r.recettes.nourriture)}${lc('Recettes boissons', r.recettes.boissons)}${r.recettes.remises ? lc('Remises', r.recettes.remises) : ''}
        ${lc('<b>= Recettes encaissées</b>', r.recettes.total, 'tot')}${lc('− Marché vivrier', -c.marcheVivrier)}${lc('− Achats boissons', -c.achatsBoissons)}
        ${lc('<b>= Marge brute</b>', c.margeBrute, 'tot')}${lc('− Frais généraux', -c.fraisGeneraux)}${lc('− Personnel', -c.personnel)}
        ${lc(`<b>= ${c.resultat >= 0 ? 'Bénéfice' : 'Perte'}</b>`, c.resultat, `tot ${c.resultat >= 0 ? 'pos' : 'neg'}`)}
      </tbody></table>${r.recettes.nonEncaisse ? `<p class="note">Factures pas encore payées : ${n(r.recettes.nonEncaisse)}</p>` : ''}</div>
      <div><h2>2. Nourriture et boissons</h2><table><thead><tr><th></th><th class="n">Nourriture</th><th class="n">Boissons</th></tr></thead><tbody>
        <tr><td>Recettes</td><td class="n">${n(r.nourriture.ca)}</td><td class="n">${n(r.boissons.ca)}</td></tr>
        <tr><td>Coût (marché / prix d'achat)</td><td class="n">${n(r.nourriture.coutMarche)}</td><td class="n">${n(r.boissons.cout)}</td></tr>
        <tr class="tot"><td>Ce que ça rapporte</td><td class="n">${n(r.nourriture.marge)}</td><td class="n">${n(r.boissons.marge)}</td></tr>
        <tr><td>Coût matière / marge %</td><td class="n">${rtPct(r.nourriture.coutPct)}</td><td class="n">${rtPct(r.boissons.margePct)}</td></tr>
      </tbody></table>${r.boissons.caSansCout ? `<p class="note">${n(r.boissons.caSansCout)} de boissons vendues sans prix d'achat (non comptées dans la marge).</p>` : ''}</div>
    </div>
    <div class="cols">
      <div><h2>3. Boissons par type</h2><table><thead><tr><th>Type</th><th class="n">Qté</th><th class="n">Recettes</th><th class="n">Coût</th><th class="n">Marge</th><th class="n">%</th></tr></thead><tbody>
        ${r.boissons.types.map(ty => `<tr><td>${e(labelTypeBoisson(ty.type))}</td><td class="n">${n(ty.quantite)}</td><td class="n">${n(ty.ca)}</td><td class="n">${n(ty.cout)}</td><td class="n">${n(ty.marge)}</td><td class="n">${rtPct(ty.margePct)}</td></tr>`).join('') || '<tr><td colspan="6" class="vide">Aucune</td></tr>'}
      </tbody></table>
      ${r.stock?.parType?.length ? `<h3>Stock au ${e(fmtDateOnly(r.fin))}</h3><table><thead><tr><th>Type</th><th class="n">Bout.</th><th class="n">Au coût</th><th class="n">À la vente</th></tr></thead><tbody>
        ${r.stock.parType.filter(p => p.bouteilles).map(p => `<tr><td>${e(labelTypeBoisson(p.type))}</td><td class="n">${n(p.bouteilles)}</td><td class="n">${n(p.valeurAchat)}</td><td class="n">${n(p.valeurStock)}</td></tr>`).join('')}
        <tr class="tot"><td>Total</td><td class="n">${n(r.stock.totaux.bouteillesEnStock)}</td><td class="n">${n(r.stock.totaux.valeurAchat)}</td><td class="n">${n(r.stock.totaux.valeurStock)}</td></tr></tbody></table>` : ''}</div>
      <div><h2>4. Où va l'argent</h2><table><thead><tr><th>Poste</th><th class="n">Montant</th><th class="n">% dép.</th><th class="n">% rec.</th></tr></thead><tbody>
        ${r.depenses.parCategorie.map(x => `<tr><td>${e(labelCategorieDepense(x.categorie))}</td><td class="n">${n(x.montant)}</td><td class="n">${rtPct(x.pctDepenses)}</td><td class="n">${rtPct(x.pctRecettes)}</td></tr>`).join('') || '<tr><td colspan="4" class="vide">Aucune dépense</td></tr>'}
        <tr class="tot"><td>Total</td><td class="n">${n(r.depenses.total)}</td><td></td><td></td></tr></tbody></table>
      ${r.achats.articles.length ? `<h3>Produits qui coûtent le plus</h3><table><thead><tr><th>Produit</th><th class="n">Total</th><th class="n">Prix min–max</th><th class="n">Économie poss.</th></tr></thead><tbody>
        ${r.achats.articles.slice(0, 10).map(a => `<tr><td>${e(a.article)} / ${e(a.unite)}</td><td class="n">${n(a.montant)}</td><td class="n">${n(a.prixMin)}–${n(a.prixMax)}</td><td class="n">${a.economiePossible ? n(a.economiePossible) : ''}</td></tr>`).join('')}</tbody></table>` : ''}</div>
    </div>
    <h2>5. Jour par jour</h2>
    <table><thead><tr><th>Date</th><th class="n">Nourriture</th>${typesJour.map(ty => `<th class="n">${e(labelTypeBoisson(ty))}</th>`).join('')}<th class="n">Boissons</th><th class="n">Recettes</th><th class="n">Espèces</th><th class="n">Dépenses</th><th class="n">Versé</th><th>Bordereau</th></tr></thead><tbody>
      ${joursActifs.map(j => `<tr><td>${e(fmtDateOnly(j.date))}</td><td class="n">${n(j.nourriture)}</td>${typesJour.map(ty => `<td class="n">${j.parType[ty] ? n(j.parType[ty]) : ''}</td>`).join('')}<td class="n">${n(j.boissons)}</td><td class="n"><b>${n(j.total)}</b></td><td class="n">${n(j.especes)}</td><td class="n">${n(j.depenses)}</td><td class="n">${j.verse ? n(j.verse) : ''}</td><td>${e(j.versements.map(v => v.reference).join(', '))}</td></tr>`).join('') || `<tr><td colspan="${8 + typesJour.length}" class="vide">Aucune activité</td></tr>`}
    </tbody></table>
    <h2>6. Versements en banque</h2>
    <table><thead><tr><th>Dépôt</th><th>Bordereau</th><th class="n">Montant</th><th>Recettes couvertes</th><th class="n">Attendu</th><th class="n">Écart</th></tr></thead><tbody>
      ${r.versements.liste.map(v => `<tr><td>${e(fmtDateOnly(v.date))}</td><td>${e(v.reference)}${v.banque ? ` (${e(v.banque)})` : ''}</td><td class="n">${n(v.montant)}</td><td>${v.periodeDebut ? `${e(fmtDateOnly(v.periodeDebut))} → ${e(fmtDateOnly(v.periodeFin))}` : '—'}</td><td class="n">${v.attendu === undefined ? '' : n(v.attendu)}</td><td class="n">${v.ecart === undefined ? '' : n(v.ecart)}</td></tr>`).join('') || '<tr><td colspan="6" class="vide">Aucun versement</td></tr>'}
    </tbody></table>
    <p class="note">Espèces encaissées ${n(r.caisse.especesEncaissees)} − dépenses en espèces ${n(r.caisse.depensesEspeces)} − versé ${n(r.caisse.verse)} = <b>${n(r.caisse.resteTheorique)}</b> qui devraient être en caisse.</p>
    ${r.pistes.length ? `<h2>7. Pistes d'économie</h2><ul class="pistes">${r.pistes.map(p => `<li class="${p.niveau}"><b>${e(p.titre)}</b> — ${e(p.texte)}</li>`).join('')}</ul>` : ''}`;

  w.document.open();
  w.document.write(`<!DOCTYPE html><html><head><meta charset="utf-8"><title>Rentabilité ${e(r.debut)} – ${e(r.fin)}</title><style>
    @page { size: A4; margin: 10mm; }
    * { box-sizing: border-box; }
    body { font-family: Arial, Helvetica, sans-serif; color: #111; font-size: 9.5pt; margin: 0 auto; width: 190mm; }
    header { display: flex; justify-content: space-between; align-items: flex-end; border-bottom: 2px solid #111; padding-bottom: 4px; margin-bottom: 6px; }
    header h1 { font-size: 15pt; margin: 0; } header .meta { text-align: right; font-size: 9pt; }
    h2 { font-size: 11pt; margin: 9px 0 4px; border-left: 4px solid #c0392b; padding-left: 6px; }
    h3 { font-size: 9.5pt; margin: 6px 0 3px; }
    .cols { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; }
    table { width: 100%; border-collapse: collapse; margin-bottom: 3px; }
    tr { page-break-inside: avoid; } thead { display: table-header-group; }
    th, td { border: 1px solid #aaa; padding: 2px 4px; text-align: left; vertical-align: top; }
    th { background: #eee; font-size: 8.5pt; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
    .n { text-align: right; white-space: nowrap; } .pct { color: #555; }
    .tot td { font-weight: bold; border-top: 2px solid #111; }
    .pos td:nth-child(2) { color: #0a6b2d; } .neg td:nth-child(2) { color: #b00020; }
    .vide { text-align: center; color: #666; font-style: italic; }
    .note { font-size: 8.5pt; color: #444; margin: 2px 0; }
    ul.pistes { margin: 0; padding-left: 16px; } ul.pistes li { margin-bottom: 2px; }
    ul.pistes li.alerte b { color: #b00020; } ul.pistes li.attention b { color: #b45309; }
    footer { margin-top: 8px; font-size: 7.5pt; color: #666; border-top: 1px solid #ccc; padding-top: 3px; }
  </style></head><body>
    <header><div><h1>Rentabilité — Cook Africa</h1><div>Montants en ${e(SITE.currency.label)}</div></div>
      <div class="meta">Période : <b>${e(periode)}</b><br>Généré le ${e(new Date().toLocaleString(SITE.currency.locale))}</div></header>
    ${html}
    <footer>Recettes = factures payées (date de la commande). Coût des boissons = quantité vendue × prix d'achat. Résultat identique au bilan de la page Rapports.</footer>
  </body></html>`);
  w.document.close();
  setTimeout(() => {
    try { ajusterALaPage(w.document); } catch { /* imprimé à taille normale */ }
    try { w.focus(); w.print(); } catch { /* l'utilisateur imprime à la main */ }
  }, 400);
}

// ── Prix d'achat des boissons (tableau) ──
window.ouvrirPrixAchat = async (seulementManquants = false) => {
  showLoader();
  const menu = await api('/api/menu');
  hideLoader();
  if (!menu) { toast(t('common.error'), 'error'); return; }
  state.paBoissons = menu.filter(m => m.categorie === 'Boissons')
    .sort((a, b) => TYPES_BOISSON.indexOf(a.typeBoisson || 'autre') - TYPES_BOISSON.indexOf(b.typeBoisson || 'autre') || a.nom.localeCompare(b.nom, 'fr'));
  document.getElementById('pa-manquants').checked = Boolean(seulementManquants);
  document.getElementById('pa-recherche').value = '';
  document.getElementById('pa-tbody').innerHTML = state.paBoissons.map(m => `<tr data-id="${m.id}" data-nom="${escapeHtml(m.nom.toLowerCase())}" data-prix="${Number(m.prix) || 0}">
    <td>${escapeHtml(m.nom)}</td><td class="rt-gris">${m.typeBoisson ? escapeHtml(labelTypeBoisson(m.typeBoisson)) : 'auto'}</td>
    <td class="n">${rtN(m.prix)}</td>
    <td><input type="number" class="pa-prix" min="0" step="1" inputmode="numeric" value="${m.prixAchat ?? ''}" data-avant="${m.prixAchat ?? ''}"></td>
    <td class="n pa-marge"></td></tr>`).join('');
  document.querySelectorAll('#pa-tbody tr').forEach(majMargePrixAchat);
  filtrerPrixAchat();
  openModal('prix-achat');
};

function majMargePrixAchat(tr) {
  const prix = Number(tr.dataset.prix);
  const v = tr.querySelector('.pa-prix').value.trim();
  const cell = tr.querySelector('.pa-marge');
  if (v === '') { cell.innerHTML = '<span class="rt-manque">prix d\'achat ?</span>'; return; }
  const marge = prix - Number(v);
  cell.innerHTML = `<span class="${marge > 0 ? '' : 'negatif'}">${rtN(marge)} (${prix ? Math.round((marge * 100) / prix) : 0} %)</span>`;
}

function filtrerPrixAchat() {
  const q = document.getElementById('pa-recherche').value.trim().toLowerCase();
  const manquants = document.getElementById('pa-manquants').checked;
  document.querySelectorAll('#pa-tbody tr').forEach(tr => {
    const vide = tr.querySelector('.pa-prix').value.trim() === '';
    tr.style.display = (!q || tr.dataset.nom.includes(q)) && (!manquants || vide || tr.querySelector('.pa-prix') === document.activeElement) ? '' : 'none';
  });
}

async function enregistrerPrixAchat() {
  const prix = [...document.querySelectorAll('#pa-tbody tr')]
    .map(tr => ({ tr, input: tr.querySelector('.pa-prix') }))
    .filter(({ input }) => input.value.trim() !== input.dataset.avant)
    .map(({ tr, input }) => ({ menuItemId: tr.dataset.id, prixAchat: input.value.trim() === '' ? null : Number(input.value) }));
  if (!prix.length) { closeModal('prix-achat'); return; }
  showLoader();
  const res = await apiEcriture('/api/rentabilite/prix-achat', { method: 'PUT', body: JSON.stringify({ prix }) });
  hideLoader();
  if (!res || res.error) { toast(res?.error || t('common.error'), 'error'); return; }
  toast(res.message || 'Prix enregistrés', 'success');
  closeModal('prix-achat');
  if (state.currentPage === 'rentabilite' && state.rentabilite) loadRentabilite();
}

document.getElementById('btn-rt-afficher')?.addEventListener('click', loadRentabilite);
document.getElementById('rt-raccourcis')?.addEventListener('click', (ev) => {
  const b = ev.target.closest('[data-rt-periode]');
  if (!b) return;
  [document.getElementById('rt-debut').value, document.getElementById('rt-fin').value] = plageRentabilite(b.dataset.rtPeriode);
  loadRentabilite();
});
document.getElementById('btn-rt-csv')?.addEventListener('click', exportRentabiliteCSV);
document.getElementById('btn-rt-pdf')?.addEventListener('click', exportRentabilitePDF);
document.getElementById('btn-rt-prix')?.addEventListener('click', () => ouvrirPrixAchat(false));
document.getElementById('btn-pa-enregistrer')?.addEventListener('click', enregistrerPrixAchat);
document.getElementById('pa-recherche')?.addEventListener('input', filtrerPrixAchat);
document.getElementById('pa-manquants')?.addEventListener('change', filtrerPrixAchat);
document.getElementById('pa-tbody')?.addEventListener('input', (ev) => {
  const tr = ev.target.closest('tr');
  if (tr) majMargePrixAchat(tr);
});

// ─── VERSEMENTS EN BANQUE ──────────────────────────────
// Admin : toute période, modification et suppression. Caissière : saisie et liste d'hier et
// d'aujourd'hui (le serveur l'impose, routes/versements.js).
async function loadVersements() {
  const admin = depEstAdmin();
  document.querySelector('#page-versements .vs-periode').style.display = admin ? 'inline-flex' : 'none';
  const d = document.getElementById('vs-debut');
  const f = document.getElementById('vs-fin');
  if (!d.value || !f.value) { d.value = plagePeriode('mois', today())[0]; f.value = today(); }
  const debut = admin ? d.value : decalerJour(today(), -1);
  const fin = admin ? f.value : today();
  const data = await api(`/api/versements?debut=${debut}&fin=${fin}`);
  if (!data) return;
  state.versements = data.versements || [];
  document.getElementById('vs-total').textContent = fmt(data.total);
  document.getElementById('vs-nb').textContent = `${state.versements.length} versement(s) · ${debut === fin ? fmtDateOnly(debut) : `du ${fmtDateOnly(debut)} au ${fmtDateOnly(fin)}`}`;
  const tbody = document.getElementById('vs-tbody');
  if (!state.versements.length) {
    tbody.innerHTML = '<tr><td colspan="7" style="text-align:center;color:var(--gray);padding:24px">Aucun versement sur cette période</td></tr>';
    return;
  }
  tbody.innerHTML = state.versements.map(v => `<tr>
    <td>${fmtDateOnly(v.date)}</td><td><strong>${escapeHtml(v.reference)}</strong>${v.note ? `<div style="font-size:.76rem;color:var(--gray)">${escapeHtml(v.note)}</div>` : ''}</td>
    <td>${escapeHtml(v.banque || '')}</td><td><strong>${fmt(v.montant)}</strong></td>
    <td>${v.periodeDebut ? escapeHtml(v.periodeDebut === v.periodeFin ? fmtDateOnly(v.periodeDebut) : `${fmtDateOnly(v.periodeDebut)} → ${fmtDateOnly(v.periodeFin)}`) : '<span style="color:var(--gray)">—</span>'}</td>
    <td style="font-size:.82rem;color:var(--gray)">${escapeHtml(v.createdByNom || v.createdBy || '')}</td>
    <td>${admin ? `<button class="btn btn-secondary btn-sm" onclick="modifierVersement('${v.id}')" title="Modifier"><i class="fas fa-edit"></i></button>
      <button class="btn btn-danger btn-sm" onclick="supprimerVersement('${v.id}')" title="Supprimer"><i class="fas fa-trash"></i></button>` : ''}</td></tr>`).join('');
}

// Jours couverts proposés : à partir du lendemain du dernier jour déjà versé, jusqu'à hier.
async function periodeVersementProposee() {
  const auj = today();
  const hier = decalerJour(auj, -1);
  let recents = state.versements || [];
  if (depEstAdmin()) {
    const data = await api(`/api/versements?debut=${decalerJour(auj, -60)}&fin=${auj}`);
    if (data?.versements) recents = data.versements;
  }
  const derniers = recents.map(v => v.periodeFin).filter(Boolean).sort();
  const dernier = derniers[derniers.length - 1];
  let debut = dernier ? decalerJour(dernier, 1) : hier;
  let fin = hier;
  if (debut > fin) { debut = auj; fin = auj; }
  const banques = [...new Set(recents.map(v => v.banque).filter(Boolean))];
  return { debut, fin, banques };
}

async function remplirFormVersement(v) {
  document.getElementById('modal-versement-title').textContent = v ? 'Modifier le versement' : 'Nouveau versement';
  document.getElementById('vs-id').value = v?.id || '';
  document.getElementById('vs-date').value = v?.date || today();
  document.getElementById('vs-date').max = today();
  if (!depEstAdmin()) document.getElementById('vs-date').min = decalerJour(today(), -1);
  document.getElementById('vs-reference').value = v?.reference || '';
  document.getElementById('vs-montant').value = v?.montant ?? '';
  document.getElementById('vs-banque').value = v?.banque || '';
  document.getElementById('vs-note').value = v?.note || '';
  document.querySelectorAll('.vs-devise').forEach(el => { el.textContent = SITE.currency.label; });
  document.getElementById('vs-periode-debut').value = v?.periodeDebut || '';
  document.getElementById('vs-periode-fin').value = v?.periodeFin || '';
  if (!v) {
    const p = await periodeVersementProposee();
    document.getElementById('vs-periode-debut').value = p.debut;
    document.getElementById('vs-periode-fin').value = p.fin;
    document.getElementById('vs-banques-liste').innerHTML = p.banques.map(b => `<option value="${escapeHtml(b)}">`).join('');
    if (p.banques.length === 1) document.getElementById('vs-banque').value = p.banques[0];
  }
}

async function enregistrerVersement() {
  const id = document.getElementById('vs-id').value;
  const body = {
    date: document.getElementById('vs-date').value,
    reference: document.getElementById('vs-reference').value.trim(),
    montant: Number(document.getElementById('vs-montant').value),
    banque: document.getElementById('vs-banque').value.trim(),
    periodeDebut: document.getElementById('vs-periode-debut').value || null,
    periodeFin: document.getElementById('vs-periode-fin').value || null,
    note: document.getElementById('vs-note').value.trim(),
  };
  if (!body.date || !body.reference || !(body.montant > 0)) { toast('Date, n° de bordereau et montant sont obligatoires', 'warning'); return; }
  showLoader();
  const res = await apiEcriture(id ? `/api/versements/${id}` : '/api/versements', { method: id ? 'PUT' : 'POST', body: JSON.stringify(body) });
  hideLoader();
  if (res?.queued) { closeModal('versement'); return; }
  if (!res?.id) { toast(res?.error || t('common.error'), 'error'); return; }
  toast(id ? 'Versement modifié' : 'Versement enregistré', 'success');
  closeModal('versement');
  loadVersements();
}

window.modifierVersement = async (id) => {
  const v = (state.versements || []).find(x => x.id === id);
  if (!v) return;
  await remplirFormVersement(v);
  openModal('versement');
};

window.supprimerVersement = async (id) => {
  const v = (state.versements || []).find(x => x.id === id);
  if (!v) return;
  const ok = await confirmDialog(`Supprimer le versement ${v.reference} de ${fmt(v.montant)} ? Il reste consultable dans la base.`, { danger: true });
  if (!ok) return;
  const res = await apiEcriture(`/api/versements/${id}`, { method: 'DELETE' });
  if (!res?.message) { toast(res?.error || t('common.error'), 'error'); return; }
  toast('Versement supprimé', 'warning');
  loadVersements();
};

window.allerAuxVersements = () => navigateTo('versements');
document.getElementById('btn-vs-afficher')?.addEventListener('click', loadVersements);
document.getElementById('btn-vs-nouveau')?.addEventListener('click', async () => { await remplirFormVersement(null); openModal('versement'); });
document.getElementById('btn-vs-enregistrer')?.addEventListener('click', enregistrerVersement);

// ─── BILAN & SUR PLACE / À EMPORTER (page Rapports) ────
// Par défaut le mois en cours : le bilan exige une période (pas de relecture de tout
// l'historique), et le rapport en profite pour ne pas relire toutes les factures non plus.
function initRapportPeriode() {
  const startEl = document.getElementById('rapp-start');
  const endEl   = document.getElementById('rapp-end');
  if (!startEl.value) startEl.value = plagePeriode('mois', today())[0];
  if (!endEl.value)   endEl.value   = today();
}

function renderBilan(b) {
  state.bilan = b;
  const resultatEl = document.getElementById('bilan-resultat');
  document.getElementById('bilan-entrees').textContent = fmt(b.entrees);
  document.getElementById('bilan-nb-ventes').textContent = t('bilan.nb_ventes', { n: b.nbVentes });
  document.getElementById('bilan-non-encaisse').textContent = b.nonEncaisse > 0
    ? t('bilan.non_encaisse', { montant: fmt(b.nonEncaisse) }) : '';
  document.getElementById('bilan-depenses').textContent = fmt(b.depenses);
  document.getElementById('bilan-dep-categories').innerHTML =
    Object.entries(b.depensesParCategorie || {}).sort((x, y) => y[1] - x[1])
      .map(([cat, total]) => `<li><span>${escapeHtml(labelCategorieDepense(cat))}</span><strong>${fmt(total)}</strong></li>`)
      .join('') || `<li><span>${t('depenses.aucune')}</span></li>`;
  resultatEl.textContent = fmt(b.resultat);
  resultatEl.classList.toggle('positif', b.resultat > 0);
  resultatEl.classList.toggle('negatif', b.resultat < 0);
  document.getElementById('bilan-resultat-label').textContent =
    b.resultat > 0 ? t('bilan.gain') : b.resultat < 0 ? t('bilan.perte') : t('bilan.equilibre');
  renderBilanTable();
}

function libellePeriode(granularite, p) {
  if (granularite === 'parSemaine') return t('bilan.semaine_du', { date: fmtDateOnly(p) });
  if (granularite === 'parMois') {
    const [an, mois] = p.split('-').map(Number);
    return new Date(Date.UTC(an, mois - 1, 1)).toLocaleDateString(SITE.currency.locale, { month: 'long', year: 'numeric', timeZone: 'UTC' });
  }
  return fmtDateOnly(p);
}

function renderBilanTable() {
  const tbody = document.getElementById('bilan-tbody');
  const b = state.bilan;
  if (!b) return;
  const granularite = document.getElementById('bilan-granularite').value;
  const lignes = b[granularite] || [];
  if (lignes.length === 0) {
    tbody.innerHTML = `<tr><td colspan="6" style="text-align:center;color:var(--gray);padding:20px">${t('rapports.aucune_donnee')}</td></tr>`;
    return;
  }
  const montant = (v) => `<span class="${v < 0 ? 'montant-negatif' : ''}">${fmt(v)}</span>`;
  tbody.innerHTML = lignes.map(l => `
    <tr>
      <td data-label="${t('bilan.th_periode')}"><strong>${escapeHtml(libellePeriode(granularite, l.periode || l.date))}</strong></td>
      <td data-label="${t('bilan.entrees')}">${fmt(l.entrees)}</td>
      <td data-label="${t('mode.sur_place')}" style="color:var(--gray)">${fmt(l['sur-place'])}</td>
      <td data-label="${t('mode.a_emporter')}" style="color:var(--gray)">${fmt(l['a-emporter'])}</td>
      <td data-label="${t('bilan.depenses')}">${fmt(l.depenses)}</td>
      <td data-label="${t('bilan.resultat')}"><strong>${montant(l.resultat)}</strong></td>
    </tr>`).join('');
}

// Cartes + détail par article. `mc` = data.modeConsommation renvoyé par /api/stats/rapport.
function renderModeStats(mc) {
  const cartes = [
    ['sur-place', 'fa-utensils', t('mode.sur_place')],
    ['a-emporter', 'fa-shopping-bag', t('mode.a_emporter')],
  ];
  const nonClasse = mc.parMode['non-classe'];
  if (nonClasse.commandes > 0) cartes.push(['non-classe', 'fa-question-circle', t('mode.non_classe')]);

  document.getElementById('modestats-cards').innerHTML = cartes.map(([cle, icone, titre]) => {
    const m = mc.parMode[cle];
    return `<div class="rapport-card">
      <h3><i class="fas ${icone}"></i> ${escapeHtml(titre)}</h3>
      <div class="kpi-value-big">${fmt(m.ca)}</div>
      <div class="kpi-label-sm">${t('modestats.ca')}</div>
      <ul class="kpi-list" style="margin-top:12px">
        <li><span>${t('modestats.commandes')}</span><strong>${m.commandes}</strong></li>
        ${m.supplements ? `<li><span>${t('modestats.supplements')}</span><strong>${m.supplements}</strong></li>` : ''}
        <li><span>${t('modestats.plats')}</span><strong>${m.platsQte}</strong></li>
        <li><span>${t('modestats.boissons')}</span><strong>${m.boissonsQte}</strong></li>
        ${m.commandesEstimees ? `<li><span>${t('modestats.dont_estimees')}</span><strong>${m.commandesEstimees}</strong></li>` : ''}
      </ul>
    </div>`;
  }).join('');

  const estimees = mc.parMode['sur-place'].commandesEstimees + mc.parMode['a-emporter'].commandesEstimees;
  document.getElementById('modestats-hint').textContent = [
    estimees ? t('modestats.hint_estimees', { n: estimees }) : '',
    nonClasse.commandes ? t('modestats.hint_non_classe', { n: nonClasse.commandes }) : '',
  ].filter(Boolean).join(' ');

  renderEmportesParJour(mc.comptesParJour || []);

  const tbody = document.getElementById('modestats-articles-tbody');
  const articles = mc.detailArticles || [];
  if (articles.length === 0) {
    tbody.innerHTML = `<tr><td colspan="6" style="text-align:center;padding:20px;color:var(--gray)">${t('rapports.aucune_vente')}</td></tr>`;
    return;
  }
  tbody.innerHTML = articles.map(a => `
    <tr>
      <td data-label="${t('rapports.th_article')}"><strong>${escapeHtml(a.nom)}</strong></td>
      <td data-label="${t('stocks.th_categorie')}" style="font-size:.82rem;color:var(--gray)">${escapeHtml(a.categorie)}</td>
      <td data-label="${t('modestats.th_qte_sur_place')}">${a['sur-place'].quantite}</td>
      <td data-label="${t('modestats.th_ca_sur_place')}">${fmt(a['sur-place'].total)}</td>
      <td data-label="${t('modestats.th_qte_a_emporter')}">${a['a-emporter'].quantite}</td>
      <td data-label="${t('modestats.th_ca_a_emporter')}">${fmt(a['a-emporter'].total)}</td>
    </tr>`).join('');
}

// « lun. 01/12 » : date courte pour les tableaux jour par jour (une ligne par jour).
function jourCourt(date) {
  return new Date(`${date}T00:00:00Z`).toLocaleDateString(SITE.currency.locale, {
    weekday: 'short', day: '2-digit', month: '2-digit', timeZone: 'UTC',
  });
}

// Emportés jour par jour : commandes sur place, commandes et plats à emporter de chaque jour
// (même règle que les cartes au-dessus, donc la ligne Total = les cartes). Colonnes
// suppléments / non classé seulement s'il y en a sur la période. Masqué pour un seul jour.
function renderEmportesParJour(jours) {
  const bloc = document.getElementById('modestats-jours');
  if (jours.length < 2) { bloc.style.display = 'none'; return; }
  bloc.style.display = '';

  const total = (mode, cle) => jours.reduce((s, j) => s + j[mode][cle], 0);
  const avecSupp = total('a-emporter', 'supplements') > 0;
  const avecNC = total('non-classe', 'commandes') + total('non-classe', 'supplements') > 0;
  const cols = [
    { titre: t('mode.sur_place'), val: j => j['sur-place'].commandes },
    { titre: t('modestats.cmd_emportees'), val: j => j['a-emporter'].commandes, emp: true },
    { titre: t('rapports.plats_a_emporter'), val: j => j['a-emporter'].plats, emp: true },
    ...(avecSupp ? [{ titre: t('modestats.supp_emportes'), val: j => j['a-emporter'].supplements, emp: true }] : []),
    ...(avecNC ? [{ titre: t('mode.non_classe'), val: j => j['non-classe'].commandes }] : []),
  ];
  const vide = (j) => !['sur-place', 'a-emporter', 'non-classe'].some(m => j[m].commandes || j[m].supplements);
  const cell = (c, v) => `<td class="n${c.emp ? ' emp' : ''}">${v}</td>`;

  document.getElementById('modestats-jours-table').innerHTML = `
    <thead><tr><th>${t('common.date')}</th>${cols.map(c => `<th class="n">${escapeHtml(c.titre)}</th>`).join('')}</tr></thead>
    <tbody>${jours.map(j => vide(j)
      ? `<tr class="jour-vide"><td>${escapeHtml(jourCourt(j.date))}</td>${cols.map(c => cell(c, '–')).join('')}</tr>`
      : `<tr><td>${escapeHtml(jourCourt(j.date))}</td>${cols.map(c => cell(c, c.emp && c.val(j) ? `<strong>${c.val(j)}</strong>` : c.val(j))).join('')}</tr>`
    ).join('')}</tbody>
    <tfoot><tr><td>${t('export.total')}</td>${cols.map(c => cell(c, jours.reduce((s, j) => s + c.val(j), 0))).join('')}</tr></tfoot>`;
}

// ─── UTILISATEURS ──────────────────────────────────────

async function loadUtilisateurs() {
  showLoader();
  const users = await api('/api/auth/utilisateurs');
  hideLoader();
  if (!users) return;
  state.utilisateurs = users;

  // Version courte (juste "Admin", pas "Administrateur") pour cette colonne étroite —
  // sinon mêmes libellés que ROLE_LABELS (voir en tête de fichier).
  const roleLabels = { admin: 'Admin', caissiere: t('utilisateurs.role_caissiere'), 'caissier-en-ligne': t('utilisateurs.role_caissier_en_ligne'), serveur: t('utilisateurs.role_serveur'), cuisiniere: t('utilisateurs.role_cuisiniere'), barman: t('utilisateurs.role_barman') };
  const roleColors = { admin: '#8B1A1A', caissiere: '#2C5F2E', 'caissier-en-ligne': '#00897B', serveur: '#9C27B0', cuisiniere: '#D4891A', barman: '#1565C0' };

  const tbody = document.getElementById('utilisateurs-tbody');
  if (users.length === 0) {
    tbody.innerHTML = `<tr><td colspan="7" style="text-align:center;padding:32px;color:var(--gray)">${t('utilisateurs.aucun')}</td></tr>`;
    return;
  }

  tbody.innerHTML = users.map(u => `
    <tr style="${!u.actif ? 'opacity:.5' : ''}">
      <td data-label="${t('utilisateurs.th_prenom')}">${u.prenom || '—'}</td>
      <td data-label="${t('utilisateurs.th_nom')}"><strong>${u.nom}</strong></td>
      <td data-label="${t('utilisateurs.th_identifiant')}" style="font-size:.82rem;color:var(--gray)">${u.username}</td>
      <td data-label="${t('utilisateurs.th_role')}"><span style="color:${roleColors[u.role] || '#666'};font-weight:700;font-size:.82rem">${roleLabels[u.role] || u.role}</span></td>
      <td data-label="${t('common.status')}"><span class="badge-status ${u.actif ? 'disponible' : 'annulee'}">${u.actif ? t('utilisateurs.actif') : t('utilisateurs.inactif')}</span></td>
      <td data-label="${t('utilisateurs.dl_connexion')}" style="font-size:.78rem;color:var(--gray)">${u.lastLogin ? fmtDate(u.lastLogin) : t('utilisateurs.jamais')}</td>
      <td data-label="${t('common.actions')}">
        <button class="btn btn-secondary btn-sm" onclick="editUtilisateur('${u.id}')">
          <i class="fas fa-edit"></i>
        </button>
        ${u.id !== state.user?.id ? `
        <button class="btn btn-${u.actif ? 'danger' : 'success'} btn-sm"
          onclick="toggleUtilisateur('${u.id}',${u.actif})">
          <i class="fas fa-${u.actif ? 'user-slash' : 'user-check'}"></i>
        </button>` : `<span style="font-size:.72rem;color:var(--gray);padding:5px">${t('utilisateurs.vous')}</span>`}
      </td>
    </tr>`).join('');
}

function openNewUtilisateur() {
  document.getElementById('modal-utilisateur-title').textContent = t('modal.util_new_title');
  document.getElementById('form-utilisateur').reset();
  document.getElementById('utilisateur-id').value = '';
  document.getElementById('utilisateur-username').disabled = false;
  document.getElementById('utilisateur-password').required = true;
  document.getElementById('utilisateur-password-label').textContent = t('utilisateurs.password_label');
  document.getElementById('utilisateur-password-hint').style.display = 'none';
  document.getElementById('utilisateur-actif-group').style.display = 'none';
  openModal('utilisateur');
}

window.editUtilisateur = (id) => {
  const u = state.utilisateurs.find(x => x.id === id);
  if (!u) return;
  document.getElementById('modal-utilisateur-title').textContent = t('utilisateurs.modifier_titre');
  document.getElementById('utilisateur-id').value      = u.id;
  document.getElementById('utilisateur-prenom').value  = u.prenom || '';
  document.getElementById('utilisateur-nom').value     = u.nom;
  document.getElementById('utilisateur-username').value   = u.username;
  document.getElementById('utilisateur-username').disabled = true;
  document.getElementById('utilisateur-role').value    = u.role;
  document.getElementById('utilisateur-password').value   = '';
  document.getElementById('utilisateur-password').required = false;
  document.getElementById('utilisateur-password-label').textContent = t('utilisateurs.nouveau_password_label');
  document.getElementById('utilisateur-password-hint').style.display = 'block';
  document.getElementById('utilisateur-actif-group').style.display = 'block';
  document.getElementById('utilisateur-actif').value = String(u.actif !== false);
  openModal('utilisateur');
};

async function saveUtilisateur() {
  const id       = document.getElementById('utilisateur-id').value;
  const prenom   = document.getElementById('utilisateur-prenom').value.trim();
  const nom      = document.getElementById('utilisateur-nom').value.trim();
  const username = document.getElementById('utilisateur-username').value.trim();
  const role     = document.getElementById('utilisateur-role').value;
  const password = document.getElementById('utilisateur-password').value;
  const actif    = document.getElementById('utilisateur-actif').value;

  if (!nom) { toast(t('utilisateurs.nom_requis'), 'warning'); return; }
  if (!id && (!username || !password)) { toast(t('utilisateurs.id_pwd_requis'), 'warning'); return; }

  showLoader();
  let res;
  if (id) {
    const body = { prenom, nom, role, actif: actif === 'true' };
    if (password) body.password = password;
    res = await api(`/api/auth/utilisateurs/${id}`, { method: 'PUT', body: JSON.stringify(body) });
  } else {
    res = await api('/api/auth/utilisateurs', {
      method: 'POST',
      body: JSON.stringify({ prenom, nom, username, password, role }),
    });
  }
  hideLoader();

  if (res?.message || res?.id) {
    toast(id ? t('utilisateurs.maj') : t('utilisateurs.cree'), 'success');
    closeModal('utilisateur');
    loadUtilisateurs();
  } else {
    toast(res?.error || t('common.error'), 'error');
  }
}

window.toggleUtilisateur = async (id, currentActif) => {
  const newActif = !currentActif;
  const u = state.utilisateurs.find(x => x.id === id);
  const label = newActif ? t('utilisateurs.reactiver') : t('utilisateurs.desactiver');
  const action = label.charAt(0).toUpperCase() + label.slice(1);
  if (!(await confirmDialog(t('utilisateurs.reactiver_desactiver_confirm', { action, nom: u?.nom || '' })))) return;
  showLoader();
  const res = await api(`/api/auth/utilisateurs/${id}`, {
    method: 'PUT',
    body: JSON.stringify({ actif: newActif }),
  });
  hideLoader();
  if (res?.message) {
    toast(t('utilisateurs.reactive_desactive', { action: newActif ? t('utilisateurs.reactiver') : t('utilisateurs.desactiver') }), newActif ? 'success' : 'warning');
    loadUtilisateurs();
  } else {
    toast(res?.error || t('common.error'), 'error');
  }
};

// ─── CONFIG WI-FI ──────────────────────────────────────

async function loadWifiConfig() {
  const data = await api('/api/wifi-config');
  if (!data) return;

  const toggle = document.getElementById('wifi-toggle');
  const status = document.getElementById('wifi-status');
  const currentIpEl = document.getElementById('wifi-current-ip');
  const listEl = document.getElementById('wifi-ips-list');
  if (!toggle || !status || !currentIpEl || !listEl) return;

  toggle.checked = data.enabled;
  status.textContent = data.enabled ? t('utilisateurs.wifi_activee') : t('utilisateurs.wifi_desactivee');
  status.style.color = data.enabled ? 'var(--success)' : 'var(--gray)';
  currentIpEl.textContent = data.currentIp || '—';

  if (!data.allowedIps || data.allowedIps.length === 0) {
    listEl.innerHTML = `<li style="color:var(--gray);font-size:.83rem">${t('utilisateurs.wifi_aucune_adresse')}</li>`;
  } else {
    listEl.innerHTML = data.allowedIps.map(ip => `
      <li style="display:flex;justify-content:space-between;align-items:center;padding:6px 0;border-bottom:1px solid var(--border)">
        <span style="font-family:monospace;font-size:.88rem">${ip}</span>
        <button class="btn btn-danger btn-sm" onclick="removeWifiIp('${ip}')">
          <i class="fas fa-trash"></i>
        </button>
      </li>`).join('');
  }
}

async function toggleWifiRestriction() {
  const res = await api('/api/wifi-config/toggle', { method: 'PATCH' });
  if (res?.message) {
    toast(res.message, res.enabled ? 'success' : 'warning');
    loadWifiConfig();
  } else {
    toast(res?.error || t('common.error'), 'error');
    loadWifiConfig(); // remettre l'état du toggle
  }
}

async function addCurrentWifiIp() {
  const res = await api('/api/wifi-config/add', { method: 'POST', body: '{}' });
  if (res?.message) { toast(res.message, 'success'); loadWifiConfig(); }
  else toast(res?.error || t('common.error'), 'error');
}

async function addManualWifiIp() {
  const input = document.getElementById('wifi-manual-ip');
  const ip = input?.value.trim();
  if (!ip) { toast(t('utilisateurs.wifi_ip_requise'), 'warning'); return; }
  const res = await api('/api/wifi-config/add', { method: 'POST', body: JSON.stringify({ ip }) });
  if (res?.message) {
    toast(t('utilisateurs.wifi_ip_ajoutee', { ip }), 'success');
    if (input) input.value = '';
    loadWifiConfig();
  } else {
    toast(res?.error || t('common.error'), 'error');
  }
}

window.removeWifiIp = async (ip) => {
  if (!(await confirmDialog(t('utilisateurs.wifi_supprimer_confirm', { ip }), { danger: true }))) return;
  const res = await api('/api/wifi-config/remove', { method: 'DELETE', body: JSON.stringify({ ip }) });
  if (res?.message) { toast(t('utilisateurs.wifi_adresse_supprimee'), 'warning'); loadWifiConfig(); }
  else toast(res?.error || t('common.error'), 'error');
};

// ─── CODE DE BAISSE DE PRIX (OTP temporaire) ───────────
// L'admin génère un code à la demande, valable "windowMinutes" (réglable ici) ;
// pendant cette fenêtre le même code autorise plusieurs baisses de prix côté
// caissière (voir askDiscountPin / trackDiscountOtp). Il n'est jamais réaffiché
// après coup — seulement au moment de sa génération.

let _discountOtpCountdown = null;

async function loadDiscountOtpStatus() {
  const data = await api('/api/discount-pin');
  const windowInput = document.getElementById('discount-otp-window');
  if (data && windowInput) windowInput.value = data.windowMinutes;
  renderDiscountOtpStatus(data?.active ? data.expiresAt : null);
}

function renderDiscountOtpStatus(expiresAt, revealedCode) {
  const el = document.getElementById('discount-otp-status');
  if (!el) return;
  clearInterval(_discountOtpCountdown);

  if (!expiresAt || new Date(expiresAt).getTime() <= Date.now()) {
    el.innerHTML = t('utilisateurs.discount_aucun_code');
    el.style.color = 'var(--gray)';
    return;
  }

  const codeLine = revealedCode
    ? `<div style="font-size:1.4rem;font-weight:700;letter-spacing:3px;margin-bottom:4px">${revealedCode}</div>`
    : '';

  const tick = () => {
    const remainingMs = new Date(expiresAt).getTime() - Date.now();
    if (remainingMs <= 0) {
      clearInterval(_discountOtpCountdown);
      el.innerHTML = t('utilisateurs.discount_code_expire');
      el.style.color = 'var(--gray)';
      return;
    }
    const m = Math.floor(remainingMs / 60000);
    const s = Math.floor((remainingMs % 60000) / 1000);
    el.innerHTML = `${codeLine}${t('utilisateurs.discount_expire_dans', { mmss: `${m}:${String(s).padStart(2, '0')}` })}`;
    el.style.color = 'var(--success)';
  };
  tick();
  _discountOtpCountdown = setInterval(tick, 1000);
}

async function generateDiscountOtp() {
  const res = await api('/api/discount-pin/generate', { method: 'POST' });
  if (!res?.code) { toast(res?.error || t('common.error'), 'error'); return; }
  renderDiscountOtpStatus(res.expiresAt, res.code);
  toast(t('utilisateurs.discount_code_genere'), 'success');
}

async function saveDiscountOtpWindow() {
  const input = document.getElementById('discount-otp-window');
  const minutes = parseInt(input?.value, 10);
  if (!Number.isInteger(minutes) || minutes < 1 || minutes > 60) {
    toast(t('utilisateurs.discount_duree_invalide'), 'warning');
    return;
  }
  const res = await api('/api/discount-pin/config', { method: 'PUT', body: JSON.stringify({ windowMinutes: minutes }) });
  if (res?.message) toast(res.message, 'success');
  else toast(res?.error || t('common.error'), 'error');
}

// ─── SESSIONS ──────────────────────────────────────────

async function loadSessions() {
  showLoader();
  const debut    = document.getElementById('filter-sess-start')?.value || '';
  const fin      = document.getElementById('filter-sess-end')?.value   || '';
  const username = document.getElementById('filter-sess-user')?.value  || '';

  let url = '/api/auth/sessions?';
  if (debut)    url += `debut=${debut}&`;
  if (fin)      url += `fin=${fin}&`;
  if (username) url += `username=${username}`;

  const sessions = await api(url);
  hideLoader();
  if (!sessions) return;

  const logins  = sessions.filter(s => s.action === 'login');
  const logouts = sessions.filter(s => s.action === 'logout');
  const users   = [...new Set(sessions.map(s => s.username))];

  document.getElementById('sess-count-login').textContent  = logins.length;
  document.getElementById('sess-count-logout').textContent = logouts.length;
  document.getElementById('sess-count-users').textContent  = users.length;

  // Peupler le filtre utilisateurs
  const sel = document.getElementById('filter-sess-user');
  const currentVal = sel.value;
  sel.innerHTML = '<option value="">Tous les utilisateurs</option>' +
    users.map(u => `<option value="${u}" ${u === currentVal ? 'selected' : ''}>${u}</option>`).join('');

  const tbody = document.getElementById('sessions-tbody');
  if (sessions.length === 0) {
    tbody.innerHTML = `<tr><td colspan="6" style="text-align:center;padding:24px;color:var(--gray)">${t('sessions.aucune')}</td></tr>`;
    return;
  }

  const roleColors = { admin: '#8B1A1A', caissiere: '#2C5F2E', serveur: '#9C27B0', cuisiniere: '#D4891A', barman: '#1565C0' };
  tbody.innerHTML = sessions.map(s => `
    <tr>
      <td data-label="${t('sessions.dl_date')}" style="font-size:.8rem">${fmtDate(s.timestamp)}</td>
      <td data-label="${t('sessions.dl_identifiant')}"><strong>${s.username}</strong></td>
      <td data-label="${t('sessions.th_nom')}" style="font-size:.85rem">${s.nom || '—'}</td>
      <td data-label="${t('sessions.th_role')}"><span style="color:${roleColors[s.role] || '#666'};font-weight:700;font-size:.82rem">${s.role}</span></td>
      <td data-label="${t('sessions.th_action')}">
        <span style="display:inline-flex;align-items:center;gap:5px;font-size:.82rem;font-weight:600;color:${s.action === 'login' ? 'var(--success)' : 'var(--gray)'}">
          <i class="fas fa-${s.action === 'login' ? 'sign-in-alt' : 'sign-out-alt'}"></i>
          ${s.action === 'login' ? t('sessions.connexion') : t('sessions.deconnexion')}
        </span>
      </td>
      <td data-label="${t('sessions.dl_ip')}" style="font-size:.78rem;color:var(--gray)">${s.ip || '—'}</td>
    </tr>`).join('');
}

// ─── Notifications ─────────────────────────────────────

function fmtRelative(iso) {
  if (!iso) return '';
  const diff = Math.floor((Date.now() - new Date(iso).getTime()) / 1000);
  if (diff < 60)   return t('sessions.a_linstant');
  if (diff < 3600) return t('sessions.il_y_a_min', { n: Math.floor(diff / 60) });
  if (diff < 86400) return t('sessions.il_y_a_h', { n: Math.floor(diff / 3600) });
  return fmtDateOnly(iso);
}

async function loadNotifBadge() {
  const notifs = await api('/api/notifications');
  if (!notifs) return;
  const unread = notifs.filter(n => !n.lu).length;
  const badge = document.getElementById('notif-badge');
  if (unread > 0) {
    badge.textContent = unread > 9 ? '9+' : unread;
    badge.style.display = 'flex';
  } else {
    badge.style.display = 'none';
  }
}

async function loadNotifPanel() {
  const el = document.getElementById('notif-list');
  el.innerHTML = '<div class="notif-loading"><i class="fas fa-spinner fa-spin"></i> Chargement…</div>';

  const notifs = await api('/api/notifications');
  if (!notifs || notifs.length === 0) {
    el.innerHTML = '<div class="notif-loading"><i class="fas fa-check-circle" style="color:var(--success)"></i> Aucune notification</div>';
    return;
  }

  el.innerHTML = notifs.map(n => `
    <div class="notif-item${n.lu ? '' : ' notif-unread'}">
      <div class="notif-icon ${n.type}"><i class="fas fa-${n.icon || 'bell'}"></i></div>
      <div style="flex:1;min-width:0">
        <div class="notif-text-title">${n.titre}</div>
        <div class="notif-text-msg">${n.message}</div>
        <div style="font-size:.72rem;color:var(--gray);margin-top:2px">
          <i class="fas fa-user" style="margin-right:3px"></i>${n.createdBy}
          &nbsp;·&nbsp;${fmtRelative(n.createdAt)}
        </div>
      </div>
    </div>`).join('');

  // Marquer tout comme lu après affichage
  api('/api/notifications/read', { method: 'PATCH' }).then(() => loadNotifBadge());
}

async function markAllNotifsRead() {
  await api('/api/notifications/read', { method: 'PATCH' });
  loadNotifBadge();
  loadNotifPanel();
}

// ─── Modals ────────────────────────────────────────────

function openModal(name) {
  document.getElementById(`modal-${name}`)?.classList.remove('hidden');
}
function closeModal(name) {
  document.getElementById(`modal-${name}`)?.classList.add('hidden');
  // Un dialogue générique (confirmDialog/promptDialog) en attente sur cette modale est résolu
  // en "annulé" ici — s'il a déjà été résolu via son bouton de validation, cet appel ne fait
  // rien (une Promise ne se résout qu'une fois).
  const resolver = state.modalResolvers[name];
  if (resolver) { delete state.modalResolvers[name]; resolver(); }
}

// ─── Dialogues génériques (remplacent confirm()/prompt() natifs) ──────
// Cohérents avec la charte graphique, centrés, avec la même transition d'ouverture que
// les autres modales — contrairement aux boîtes natives du navigateur, qui ne peuvent pas
// être stylées et cassent la fluidité de l'interface.

function confirmDialog(message, opts = {}) {
  const { title = t('modal.confirm_title'), confirmLabel = t('modal.confirm_ok'), cancelLabel = t('modal.cancel'), danger = false } = opts;
  return new Promise(resolve => {
    document.getElementById('confirm-title').textContent = title;
    document.getElementById('confirm-message').textContent = message;
    const okBtn = document.getElementById('confirm-btn-ok');
    okBtn.textContent = confirmLabel;
    okBtn.className = `btn ${danger ? 'btn-danger' : 'btn-primary'}`;
    document.getElementById('confirm-btn-cancel').textContent = cancelLabel;

    state.modalResolvers.confirm = () => resolve(false);
    okBtn.onclick = () => { resolve(true); closeModal('confirm'); };
    document.getElementById('confirm-btn-cancel').onclick = () => closeModal('confirm');

    openModal('confirm');
    setTimeout(() => okBtn.focus(), 50);
  });
}

function promptDialog(message, opts = {}) {
  const { title = t('modal.prompt_title'), placeholder = '', defaultValue = '', inputType = 'text', confirmLabel = t('modal.prompt_ok') } = opts;
  return new Promise(resolve => {
    document.getElementById('prompt-title').textContent = title;
    document.getElementById('prompt-message').textContent = message;
    const input = document.getElementById('prompt-input');
    input.type = inputType;
    input.placeholder = placeholder;
    input.value = defaultValue;
    const okBtn = document.getElementById('prompt-btn-ok');
    okBtn.textContent = confirmLabel;

    const submit = () => { resolve(input.value.trim()); closeModal('prompt'); };
    state.modalResolvers.prompt = () => resolve(null);
    okBtn.onclick = submit;
    document.getElementById('prompt-btn-cancel').onclick = () => closeModal('prompt');
    input.onkeydown = e => { if (e.key === 'Enter') submit(); };

    openModal('prompt');
    setTimeout(() => input.focus(), 50);
  });
}

function showCopyLinkDialog(message, link) {
  document.getElementById('copy-link-message').textContent = message;
  const input = document.getElementById('copy-link-input');
  input.value = link;
  document.getElementById('copy-link-btn-copy').onclick = async () => {
    try {
      await navigator.clipboard.writeText(link);
      toast(t('modal.link_copied'), 'success');
    } catch {
      input.select();
      toast(t('modal.select_and_copy'), 'warning');
    }
  };
  openModal('copy-link');
  setTimeout(() => input.select(), 50);
}

// ─── Rafraîchissement forcé (clic sur le logo) ─────────
// Équivalent d'un Ctrl+Shift+R : vide le cache du service worker (l'appli
// est en mode réseau-d'abord, donc ça ne change rien en ligne, mais évite
// tout contenu obsolète si le prochain chargement se fait hors-ligne) puis
// recharge la page en cassant le cache HTTP du shell.
document.getElementById('sidebar-logo')?.addEventListener('click', async () => {
  try {
    if ('caches' in window) {
      const keys = await caches.keys();
      await Promise.all(keys.map(k => caches.delete(k)));
    }
  } catch { /* best-effort */ }
  window.location.href = window.location.pathname + '?refresh=' + Date.now();
});

// ─── Service Worker ────────────────────────────────────

if ('serviceWorker' in navigator) {
  const forceSkip = worker => worker.postMessage('SKIP_WAITING');
  let swReg = null;

  navigator.serviceWorker.register('/sw.js', { updateViaCache: 'none' })
    .then(reg => {
      swReg = reg;

      // Si un nouveau SW est déjà en attente, le forcer à s'activer immédiatement
      if (reg.waiting) forceSkip(reg.waiting);

      // Quand un nouveau SW s'installe pendant que la page est ouverte
      reg.addEventListener('updatefound', () => {
        const installing = reg.installing;
        installing.addEventListener('statechange', () => {
          if (installing.state === 'installed' && navigator.serviceWorker.controller) {
            forceSkip(installing);
          }
        });
      });

      return reg.update();
    })
    .catch(() => {});

  // Une PWA installée reste souvent "suspendue" en arrière-plan sans jamais
  // recharger la page, donc sans jamais ré-exécuter le code ci-dessus : sans ça,
  // elle continue de tourner sur l'ancien code même longtemps après un nouveau
  // déploiement. On revérifie donc aussi à chaque retour au premier plan.
  //
  // Après une LONGUE absence (ex. laissée ouverte toute la nuit), swReg.update()
  // seul ne suffit pas : Android peut geler complètement l'onglet pendant la pause
  // (timers, EventSource, tout figé), donc au retour, l'app tourne encore avec l'état
  // d'hier (tableau de bord, commandes...) et une connexion SSE zombie qui ne se
  // rétablit pas forcément proprement — symptôme observé le 28/09 (chiffres de la
  // veille + "Impossible de contacter le serveur" alors que Render ET AWS répondaient
  // normalement). Un vrai rechargement complet après un long silence règle les deux
  // d'un coup : nouvelle exécution de app.js, nouvel appel initBackend(), nouvelle
  // connexion SSE — plus fiable que d'essayer de reconstituer l'état après une
  // suspension de durée inconnue. Seuil à 10 min pour ne jamais interrompre une
  // absence courte (répondre au téléphone, prendre une photo) où une commande pourrait
  // être en cours de saisie.
  let hiddenAt = null;
  const LONG_IDLE_MS = 10 * 60_000;
  function onResume() {
    const idleMs = hiddenAt ? Date.now() - hiddenAt : 0;
    hiddenAt = null;
    if (idleMs > LONG_IDLE_MS) { window.location.reload(); return; }
    if (swReg) swReg.update().catch(() => {});
  }
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') { hiddenAt = Date.now(); return; }
    if (document.visibilityState === 'visible') onResume();
  });
  // 'focus' en secours : sur certains Android/navigateurs, un onglet gelé puis restauré
  // ne déclenche pas toujours visibilitychange de façon fiable (bug/optimisation
  // batterie constructeur) — voir rapport du 28/09.
  window.addEventListener('focus', onResume);
  // 'pageshow' avec persisted=true = page restaurée depuis le bfcache (retour arrière,
  // ou certains cas de reprise d'onglet) : c'est TOUJOURS un signal d'état potentiellement
  // périmé, donc rechargement systématique plutôt que de dépendre du seuil de 10 min.
  window.addEventListener('pageshow', e => { if (e.persisted) window.location.reload(); });

  // Quand le nouveau SW prend le contrôle, recharger pour avoir la dernière version
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    window.location.reload();
  });
}

window.addEventListener('online',  () => document.body.classList.remove('offline'));
window.addEventListener('offline', () => document.body.classList.add('offline'));

// ─── Event Listeners ───────────────────────────────────

document.addEventListener('DOMContentLoaded', async () => {

  // Traduit tout le HTML statique porteur de data-i18n / data-i18n-placeholder /
  // data-i18n-title (voir i18n.js) — avant tout le reste, pour éviter un flash de
  // français sur le site anglais.
  applyI18n();

  // Libellés avec devise intégrée (prix, montant réservation…) — entièrement pilotés
  // par JS plutôt que data-i18n, pour ne pas écraser un <span> imbriqué avec
  // textContent. Le reste des montants affichés passe par fmt(), qui inclut déjà
  // SITE.currency.label.
  document.getElementById('label-plat-prix').textContent = t('modal.plat_prix_label', { devise: SITE.currency.label });
  document.getElementById('label-resa-montant').textContent = t('modal.resa_montant_label', { devise: SITE.currency.label });
  document.getElementById('label-resa-avance').textContent = t('modal.resa_avance_label', { devise: SITE.currency.label });

  updateOfflineBadge();
  await initBackend();

  // Login
  document.getElementById('login-form').addEventListener('submit', async e => {
    e.preventDefault();
    const btn = document.getElementById('login-btn');
    const err = document.getElementById('login-error');
    btn.disabled = true; btn.innerHTML = `<i class="fas fa-spinner fa-spin"></i> ${t('login.connecting')}`;
    err.style.display = 'none';

    try {
      const res = await fetchWithFailover('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          username: document.getElementById('login-username').value,
          password: document.getElementById('login-password').value,
        }),
      });
      const data = await res.json();
      if (data.token) {
        await loginFlow(data.token, data.user);
      } else {
        // data.message/data.error viennent du serveur (encore en français, hors
        // périmètre de cette passe — voir décision utilisateur "client d'abord").
        err.textContent = data.error === 'wifi_restricted'
          ? t('login.wifi_restricted')
          : (data.message || data.error || t('login.invalid'));
        err.style.display = 'block';
      }
    } catch {
      // Avant d'afficher l'erreur : un onglet resté ouvert/gelé longtemps peut tourner
      // sur un app.js ancien pour lequel une mise à jour a déjà été téléchargée par le
      // SW mais jamais activée (reg.waiting) — c'est presque toujours la vraie cause
      // quand Render ET AWS répondent normalement par ailleurs (rapport du 28/09 : le
      // même identifiant échouait en navigation normale/PWA mais passait toujours en
      // navigation privée, qui charge forcément le code le plus récent). On force son
      // activation et on recharge tout de suite plutôt que d'afficher une erreur qu'un
      // simple rechargement réglerait.
      let healed = false;
      if ('serviceWorker' in navigator) {
        try {
          const reg = await navigator.serviceWorker.getRegistration();
          if (reg?.waiting) { reg.waiting.postMessage('SKIP_WAITING'); healed = true; }
        } catch {}
      }
      if (healed) { window.location.reload(); return; }

      // Sinon (aucune mise à jour en attente détectée, ou detection elle-même
      // impossible sur cet onglet figé) : lien "Recharger" cliquable, secours manuel
      // immédiat sans devoir fermer et rouvrir l'application.
      err.innerHTML = `${t('login.server_unreachable')} — <a href="#" id="login-reload-link">${t('login.reload_hint')}</a>`;
      err.style.display = 'block';
      document.getElementById('login-reload-link')?.addEventListener('click', ev => {
        ev.preventDefault();
        window.location.reload();
      });
    } finally {
      btn.disabled = false; btn.innerHTML = `<i class="fas fa-sign-in-alt"></i> ${t('login.submit')}`;
    }
  });

  // Logout
  document.getElementById('logout-btn').addEventListener('click', async () => {
    if (await confirmDialog(t('nav.logout_confirm'))) logout(true);
  });

  // Bascule multi-site (admin)
  document.getElementById('switch-site-btn').addEventListener('click', openSwitchSite);
  document.getElementById('btn-switch-site-login').addEventListener('click', submitSwitchSiteLogin);

  // Navigation
  document.querySelectorAll('.nav-item[data-page]').forEach(el => {
    el.addEventListener('click', () => {
      navigateTo(el.dataset.page);
      // Fermer la sidebar sur mobile
      document.getElementById('main-sidebar')?.classList.remove('open');
      document.getElementById('sidebar-overlay')?.classList.remove('visible');
    });
  });

  // Hamburger (mobile)
  document.getElementById('sidebar-toggle')?.addEventListener('click', () => {
    document.getElementById('main-sidebar')?.classList.toggle('open');
    document.getElementById('sidebar-overlay')?.classList.toggle('visible');
  });
  document.getElementById('sidebar-overlay')?.addEventListener('click', () => {
    document.getElementById('main-sidebar')?.classList.remove('open');
    document.getElementById('sidebar-overlay')?.classList.remove('visible');
  });

  // Close modals via [data-modal] buttons
  document.querySelectorAll('[data-modal]').forEach(btn => {
    btn.addEventListener('click', () => closeModal(btn.dataset.modal));
  });

  // Close modal clicking overlay
  document.querySelectorAll('.modal-overlay').forEach(overlay => {
    overlay.addEventListener('click', e => {
      if (e.target === overlay) {
        const id = overlay.id.replace('modal-', '');
        closeModal(id);
      }
    });
  });

  // Close modal avec Échap — la modale visible la plus récente uniquement
  document.addEventListener('keydown', e => {
    if (e.key !== 'Escape') return;
    const open = document.querySelector('.modal-overlay:not(.hidden)');
    if (open) closeModal(open.id.replace('modal-', ''));
  });

  // Notifications
  document.getElementById('notif-btn').addEventListener('click', () => {
    const panel = document.getElementById('notif-panel');
    panel.classList.toggle('hidden');
    if (!panel.classList.contains('hidden')) loadNotifPanel();
  });
  document.getElementById('notif-close').addEventListener('click', () => {
    document.getElementById('notif-panel').classList.add('hidden');
  });
  document.getElementById('notif-mark-read').addEventListener('click', markAllNotifsRead);

  // ── Commandes ──
  document.getElementById('btn-new-commande').addEventListener('click', () => openNewCommande('sur-place'));
  document.getElementById('btn-new-commande-ligne')?.addEventListener('click', () => openNewCommande('en-ligne'));
  document.getElementById('btn-filter-cmdligne')?.addEventListener('click', loadCommandesLigne);
  // Filtrage immédiat au changement de période, sans avoir à cliquer sur "Filtrer"
  document.getElementById('filter-cmdligne-start')?.addEventListener('change', loadCommandesLigne);
  document.getElementById('filter-cmdligne-end')?.addEventListener('change', loadCommandesLigne);
  document.getElementById('btn-copy-lien-client')?.addEventListener('click', async () => {
    const lien = `${window.location.origin}/commander`;
    try {
      await navigator.clipboard.writeText(lien);
      toast(t('cmdligne.copied'), 'success');
    } catch {
      showCopyLinkDialog(t('cmdligne.copy_dialog_hint'), lien);
    }
  });

  // ── Recherche d'article : panier (nouvelle commande) + modification commande ──
  panierPicker  = setupMenuSearchPicker('menu-search-wrapper', 'cmd-menu-search', 'cmd-menu-clear', 'menu-search-dropdown', addToPanier);
  editcmdPicker = setupMenuSearchPicker('editcmd-search-wrapper', 'editcmd-menu-search', 'editcmd-menu-clear', 'editcmd-menu-dropdown', addToEditCommande, { ouvrirAuFocus: false });

  document.getElementById('btn-save-commande').addEventListener('click', saveCommande);
  document.getElementById('btn-filter-cmd').addEventListener('click', () => { state.cmdToutesActives = false; loadCommandes(); });
  document.getElementById('btn-editcmd-save').addEventListener('click', saveEditCommande);
  bindModeToggle('cmd-mode-toggle', (mode) => {
    state.panierMode = { mode, manuel: true };
    renderModeToggle('cmd-mode-toggle', 'cmd-mode-hint', state.panierMode, state.user?.role);
  });
  bindModeToggle('editcmd-mode-toggle', (mode) => {
    state.editMode = { ...state.editMode, mode, manuel: true, touche: true };
    renderModeToggle('editcmd-mode-toggle', 'editcmd-mode-hint', state.editMode, state.editMode.role);
  });
  document.getElementById('cmd-supplement').addEventListener('change', (e) => {
    state.panierSupplement = { ...state.panierSupplement, coche: e.target.checked, manuel: true };
    if (!e.target.checked) state.panierSupplement.parentId = '';
    renderPanier();
  });
  document.getElementById('cmd-parent').addEventListener('change', (e) => {
    state.panierSupplement.parentId = e.target.value;
    // Plus de commande d'origine : le type redevient celui de la règle.
    if (!e.target.value) state.panierMode = { mode: modeParDefautClient(state.user?.role, state.panier), manuel: false };
    renderPanier();
  });
  document.getElementById('cmd-date-input').addEventListener('change', rechargerParentCandidats);

  // ── Dépenses (admin) ──
  document.getElementById('btn-new-depense').addEventListener('click', openNewDepense);
  document.getElementById('btn-save-depense').addEventListener('click', saveDepense);
  document.getElementById('btn-load-depenses').addEventListener('click', loadDepenses);
  document.getElementById('dep-periode').addEventListener('change', () => { syncDepensePeriodeUI(); loadDepenses(); });
  document.getElementById('dep-ref').addEventListener('change', loadDepenses);
  document.getElementById('bilan-granularite').addEventListener('change', renderBilanTable);

  // ── Facturation ──
  document.getElementById('btn-new-facture').addEventListener('click', openNewFacture);
  document.getElementById('btn-save-new-facture').addEventListener('click', saveNewFacture);
  document.getElementById('btn-confirm-pay-facture').addEventListener('click', confirmPayFacture);
  document.getElementById('btn-toggle-pay-prices').addEventListener('click', togglePayFacturePrices);
  document.getElementById('btn-save-pay-facture-prices').addEventListener('click', savePayFacturePrices);
  document.getElementById('btn-filter-fact').addEventListener('click', loadFactures);
  // Filtrage immédiat au changement de période/statut, sans avoir à cliquer sur "Filtrer"
  document.getElementById('filter-fact-start').addEventListener('change', loadFactures);
  document.getElementById('filter-fact-end').addEventListener('change', loadFactures);
  document.getElementById('filter-fact-statut').addEventListener('change', loadFactures);
  document.getElementById('btn-print-facture').addEventListener('click', printFacture);
  document.getElementById('btn-repair-numeros')?.addEventListener('click', repairNumeros);
  document.getElementById('btn-editfact-save').addEventListener('click', saveEditFacture);
  editfactPicker = setupMenuSearchPicker('editfact-search-wrapper', 'editfact-menu-search', 'editfact-menu-clear', 'editfact-menu-dropdown', addToEditFacture, { ouvrirAuFocus: false });
  resaMenuPicker  = setupMenuSearchPicker('resa-menu-search-wrapper', 'resa-menu-search', 'resa-menu-clear', 'resa-menu-dropdown', addToResaMenu);

  // ── Menu ──
  document.getElementById('btn-new-plat').addEventListener('click', openNewPlat);
  document.getElementById('btn-save-plat').addEventListener('click', savePlat);
  document.getElementById('btn-seed-menu').addEventListener('click', seedMenu);
  document.getElementById('filter-menu-cat').addEventListener('change', () => renderMenu(state.menu));
  document.getElementById('filter-menu-recherche').addEventListener('input', () => renderMenu(state.menu));

  // ── Réservations ──
  document.getElementById('btn-new-reservation').addEventListener('click', openNewReservation);
  document.getElementById('btn-save-reservation').addEventListener('click', saveReservation);
  document.getElementById('resa-montant').addEventListener('input', updateResaRestePreview);
  document.getElementById('resa-avance').addEventListener('input', updateResaRestePreview);

  // ── Stocks ──
  document.getElementById('btn-save-plats-jour').addEventListener('click', saveStocksPlats);

  // ── Rapports ──
  document.getElementById('btn-load-rapport').addEventListener('click', loadRapport);
  document.getElementById('btn-export-csv').addEventListener('click', exportCSV);
  document.getElementById('btn-export-pdf').addEventListener('click', exportPDF);
  document.getElementById('plat-categorie').addEventListener('change', syncChampTypeBoisson);

  // ── Sessions ──
  document.getElementById('btn-filter-sessions').addEventListener('click', loadSessions);

  // ── Utilisateurs ──
  document.getElementById('btn-new-utilisateur')?.addEventListener('click', openNewUtilisateur);
  document.getElementById('btn-save-utilisateur')?.addEventListener('click', saveUtilisateur);

  // ── Config Wi-Fi ──
  document.getElementById('wifi-toggle')?.addEventListener('change', toggleWifiRestriction);
  document.getElementById('btn-add-wifi-ip')?.addEventListener('click', addCurrentWifiIp);
  document.getElementById('btn-add-wifi-manual-ip')?.addEventListener('click', addManualWifiIp);
  document.getElementById('wifi-manual-ip')?.addEventListener('keydown', e => { if (e.key === 'Enter') addManualWifiIp(); });

  // ── Code de baisse de prix (OTP) ──
  document.getElementById('btn-generate-discount-otp')?.addEventListener('click', generateDiscountOtp);
  document.getElementById('btn-save-discount-otp-window')?.addEventListener('click', saveDiscountOtpWindow);

  // ── Atterrissage après bascule multi-site ──
  // #switchToken=... dans l'URL prime sur toute session ca_token existante — voir
  // confirmSwitchSite(). Consommé avant tout le reste : traité et nettoyé une seule
  // fois, avec ou sans succès, jamais retraité au rechargement suivant.
  if (await consumeSwitchToken()) return;

  // ── Restauration session ──
  // Vérifie le token côté serveur avant de restaurer la session.
  // Évite que le navigateur normal reste bloqué avec un token expiré.
  const savedToken = localStorage.getItem('ca_token');
  const savedUser  = localStorage.getItem('ca_user');
  if (savedToken && savedUser) {
    state.token = savedToken;
    const me = await api('/api/auth/me');
    if (me?.id) {
      await hideSplash();
      try {
        await loginFlow(savedToken, me, true);
      } catch {
        logout();
        hideLoader();
      }
    } else if (localStorage.getItem('ca_token')) {
      // Le token est toujours présent : si le serveur l'avait rejeté (401),
      // api() aurait déjà appelé logout() et supprimé ca_token synchroniquement.
      // Ici l'échec vient donc du réseau (hors-ligne) — on restaure la session
      // depuis les infos utilisateur sauvegardées localement plutôt que déconnecter.
      await hideSplash();
      try {
        await loginFlow(savedToken, JSON.parse(savedUser), true);
      } catch {
        logout();
        hideLoader();
      }
    } else {
      await hideSplash();
      hideLoader();
    }
  } else {
    await hideSplash();
    hideLoader();
  }
});
