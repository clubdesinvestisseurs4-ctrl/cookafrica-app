// Stock des boissons — voir utils/stockBoissons.js. Réservé à l'admin, comme les dépenses.
//   GET    /api/stock-boissons/etat?debut=&fin=         → stock restant, valeur, ventes déclarées
//   GET    /api/stock-boissons/mouvements?debut=&fin=   → entrées / sorties saisies
//   POST   /api/stock-boissons/mouvements               → { date, sens, motif, note, lignes[] }
//   PUT    /api/stock-boissons/mouvements/:id           → modifie une saisie (l'ancienne version est gardée)
//   DELETE /api/stock-boissons/mouvements/:id           → suppression douce (gardée en base)
const express = require('express');
const { db, FieldValue } = require('../firebase-admin');
const { authenticateToken, requireRole } = require('../middleware/auth');
const cache = require('../utils/cache');
const { menuEnCache } = require('../utils/listes');
const { validerMouvement, calculerEtat } = require('../utils/stockBoissons');
const { lireVersionne, marquerModifie } = require('../utils/cacheVersionne');

const router = express.Router();
router.use(authenticateToken, requireRole('admin'));

const COLL = 'stock_boissons_mouvements';
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const today = () => new Date().toISOString().slice(0, 10);

const boissonsDuMenu = async () => (await menuEnCache()).filter(m => m.categorie === 'Boissons');

// Tous les mouvements (le stock se calcule depuis le premier) — en cache, rechargés dès qu'une
// saisie a été faite sur n'importe quel serveur (voir utils/cacheVersionne.js).
const VERSION = 'stock-boissons';
const tousMouvements = () => lireVersionne(VERSION, async () => {
  const snap = await db.collection(COLL).get();
  return snap.docs.map(d => ({ id: d.id, ...d.data() }));
});

// Un prix d'achat saisi à une entrée devient le prix d'achat de la boisson dans le menu (celui de
// la rentabilité), sauf si le menu a déjà un prix plus récent que cette entrée.
async function reporterPrixAchat(lignes, date, boissons) {
  const batch = db.batch();
  let n = 0;
  for (const l of lignes || []) {
    if (l.prixAchat === null || l.prixAchat === undefined) continue;
    const m = boissons.get(l.menuItemId);
    if (!m || (m.prixAchatMaj && m.prixAchatMaj > date) || m.prixAchat === l.prixAchat) continue;
    batch.update(db.collection('menu').doc(m.id), { prixAchat: Math.round(l.prixAchat), prixAchatMaj: date });
    n += 1;
  }
  if (!n) return;
  await batch.commit();
  cache.del('menu:list', 'public:menu');
}

function lirePeriode(q) {
  const debut = q.debut || today();
  const fin = q.fin || debut;
  if (!DATE_RE.test(debut) || !DATE_RE.test(fin) || debut > fin) return null;
  return { debut, fin };
}

router.get('/etat', async (req, res) => {
  try {
    const p = lirePeriode(req.query);
    if (!p) return res.status(400).json({ error: 'Période invalide' });
    const [boissons, mouvements] = await Promise.all([boissonsDuMenu(), tousMouvements()]);
    // Saisies manuelles uniquement : la caisse n'entre plus dans le calcul (décision du 2026-11-17).
    res.json(calculerEtat({ boissons, mouvements, ...p }));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.get('/mouvements', async (req, res) => {
  try {
    const p = lirePeriode(req.query);
    if (!p) return res.status(400).json({ error: 'Période invalide' });
    const liste = (await tousMouvements())
      .filter(m => !m.supprime && m.date >= p.debut && m.date <= p.fin)
      .sort((a, b) => b.date.localeCompare(a.date) || String(b.createdAt).localeCompare(String(a.createdAt)));
    res.json(liste);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/mouvements', async (req, res) => {
  try {
    const boissons = new Map((await boissonsDuMenu()).map(b => [b.id, b]));
    const { data, error } = validerMouvement(req.body, boissons, today());
    if (error) return res.status(400).json({ error });
    const doc = {
      ...data, supprime: false,
      createdBy: req.user.username, createdByNom: req.user.nom || req.user.username, createdAt: new Date().toISOString(),
    };
    const ref = await db.collection(COLL).add(doc);
    await marquerModifie(VERSION);
    cache.delPrefix('rentabilite:');
    if (doc.sens === 'entree') await reporterPrixAchat(doc.lignes, doc.date, boissons);
    res.status(201).json({ id: ref.id, ...doc });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.put('/mouvements/:id', async (req, res) => {
  try {
    const ref = db.collection(COLL).doc(req.params.id);
    const snap = await ref.get();
    if (!snap.exists || snap.data().supprime) return res.status(404).json({ error: 'Cette saisie a été supprimée entre-temps : rechargez la page' });
    const boissons = new Map((await boissonsDuMenu()).map(b => [b.id, b]));
    const { data, error } = validerMouvement(req.body, boissons, today());
    if (error) return res.status(400).json({ error });
    const avant = snap.data();
    const ancienne = { date: avant.date, sens: avant.sens, motif: avant.motif, note: avant.note || '',
      lignes: avant.lignes || null, de: avant.de || null, vers: avant.vers || null,
      remplaceePar: req.user.username, remplaceeLe: new Date().toISOString() };
    const maj = {
      ...data, lignes: data.lignes || FieldValue.delete(), de: data.de || FieldValue.delete(), vers: data.vers || FieldValue.delete(),
      modifieBy: req.user.username, modifieByNom: req.user.nom || req.user.username, modifieAt: new Date().toISOString(),
      versionsPrecedentes: FieldValue.arrayUnion(ancienne),
    };
    await ref.update(maj);
    await marquerModifie(VERSION);
    cache.delPrefix('rentabilite:');
    if (data.sens === 'entree') await reporterPrixAchat(data.lignes, data.date, boissons);
    res.json({ id: ref.id, ...avant, ...data, modifieAt: maj.modifieAt });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.delete('/mouvements/:id', async (req, res) => {
  try {
    const ref = db.collection(COLL).doc(req.params.id);
    const snap = await ref.get();
    if (!snap.exists) return res.status(404).json({ error: 'Mouvement introuvable' });
    // Déjà supprimée (double clic, écran pas encore à jour) : ce n'est pas une erreur.
    if (snap.data().supprime) {
      await marquerModifie(VERSION);
      return res.json({ message: 'Saisie déjà supprimée' });
    }
    await ref.update({ supprime: true, supprimeBy: req.user.username, supprimeAt: new Date().toISOString() });
    await marquerModifie(VERSION);
    cache.delPrefix('rentabilite:');
    res.json({ message: 'Mouvement supprimé' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
