// Code OTP admin requis pour qu'une caissière baisse le prix d'un article de
// facture sous son tarif catalogue (menu). L'admin le génère à la demande
// (settings/discountOtp : codeHash + expiresAt) — pas de code fixe, il expire
// après "windowMinutes" (settings/discountOtpConfig, réglable, défaut 5 min).
// Pendant la fenêtre, le même code reste valable pour plusieurs baisses de
// prix (voir discountValidUntil renvoyé par factures.js).
const bcrypt = require('bcryptjs');

let _cache = null;
let _cacheTs = 0;
const CACHE_TTL = 10 * 1000; // court : un code fraîchement généré doit être pris en compte vite

const DEFAULT_WINDOW_MINUTES = 5;

function invalidateCache() {
  _cache = null;
  _cacheTs = 0;
}

async function getOtpDoc() {
  if (_cache !== null && Date.now() - _cacheTs < CACHE_TTL) return _cache;
  const { db } = require('../firebase-admin');
  const doc = await db.collection('settings').doc('discountOtp').get();
  _cache = doc.exists ? doc.data() : null;
  _cacheTs = Date.now();
  return _cache;
}

async function getWindowMinutes() {
  const { db } = require('../firebase-admin');
  const doc = await db.collection('settings').doc('discountOtpConfig').get();
  const minutes = doc.exists ? Number(doc.data().windowMinutes) : NaN;
  return Number.isFinite(minutes) && minutes > 0 ? minutes : DEFAULT_WINDOW_MINUTES;
}

// Vérifie le code saisi par la caissière contre l'OTP actif. Retourne
// { valid, expiresAt } — expiresAt (ISO) permet au client de mémoriser la
// fenêtre en cours et de ne pas resaisir le code pour chaque article baissé.
async function verifyDiscountPin(pin) {
  if (!pin) return { valid: false };
  const otp = await getOtpDoc();
  if (!otp || !otp.codeHash || !otp.expiresAt) return { valid: false };
  if (new Date(otp.expiresAt).getTime() <= Date.now()) return { valid: false };
  const match = await bcrypt.compare(String(pin), otp.codeHash);
  return match ? { valid: true, expiresAt: otp.expiresAt } : { valid: false };
}

// Code remis en service le 2026-12-14 (il avait été retiré le 2026-09-23) : on peut monter un
// prix librement, mais le baisser sous le tarif du menu demande le code, et l'admin est prévenu.
//
// Lignes baissées = prix sous le tarif du menu ET plus bas que le prix que cet article avait
// déjà sur la facture (`avant`). Une baisse déjà autorisée n'est pas redemandée quand on
// modifie autre chose. Les lignes sans menuItemId (bons cadeaux, hors carte) ne sont pas
// concernées : elles n'ont pas de tarif de référence. Fonction pure, testée.
function lignesBaissees(items, menu, avant = []) {
  const tarif = new Map((menu || []).map(m => [m.id, Number(m.prix)]));
  const prixAvant = new Map();
  for (const a of avant || []) {
    if (a.menuItemId) prixAvant.set(a.menuItemId, Math.min(prixAvant.get(a.menuItemId) ?? Infinity, Number(a.prix)));
  }
  return (items || []).filter(i => {
    if (!i.menuItemId || !tarif.has(i.menuItemId)) return false;
    const p = Number(i.prix);
    if (!(p < tarif.get(i.menuItemId))) return false;
    return !prixAvant.has(i.menuItemId) || p < prixAvant.get(i.menuItemId);
  }).map(i => ({ menuItemId: i.menuItemId, nom: i.nom, prix: Number(i.prix), tarif: tarif.get(i.menuItemId) }));
}

// Contrôle d'une écriture d'articles de facture. Retourne :
//   { refus: {...} }            → répondre 403 avec ce corps (code absent ou faux)
//   { baisses: [], validUntil } → accepté ; `baisses` à signaler à l'admin
async function controlerBaisses({ user, items, avant, discountPin }) {
  if (user?.role === 'admin') return { baisses: [] }; // c'est l'admin qui donne le code
  const { menuEnCache } = require('./listes');
  const baisses = lignesBaissees(items, await menuEnCache(), avant);
  if (!baisses.length) return { baisses };
  const { valid, expiresAt } = await verifyDiscountPin(discountPin);
  if (!valid) {
    return {
      refus: {
        error: discountPin ? 'Code faux ou expiré : demandez un nouveau code à l\'administrateur'
          : 'Code admin requis pour baisser un prix sous le tarif normal',
        requiresDiscountPin: true,
        articles: baisses.map(b => b.nom),
      },
    };
  }
  return { baisses, validUntil: expiresAt };
}

module.exports = {
  getOtpDoc, getWindowMinutes, verifyDiscountPin, invalidateCache, lignesBaissees, controlerBaisses,
  DEFAULT_WINDOW_MINUTES,
};