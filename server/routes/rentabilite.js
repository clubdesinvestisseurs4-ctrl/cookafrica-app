// Rentabilité — voir utils/rentabilite.js. Administrateur uniquement.
//   GET /api/rentabilite?debut=&fin=   → recettes nourriture / boissons par type, coûts, frais
//                                        généraux, achats détaillés, versements, pistes d'économie
//   PUT /api/rentabilite/prix-achat    → { prix: [{ menuItemId, prixAchat }] } prix d'achat des boissons
const express = require('express');
const { db } = require('../firebase-admin');
const { authenticateToken, requireRole } = require('../middleware/auth');
const cache = require('../utils/cache');
const { listeParPeriode, menuEnCache } = require('../utils/listes');
const { computeRentabilite } = require('../utils/rentabilite');
const { calculerEtat } = require('../utils/stockBoissons');
const { calculerEtat: etatFournitures } = require('../utils/fournitures');
const { validerPrixAchat } = require('./menu');
const { lireVersionne } = require('../utils/cacheVersionne');

const router = express.Router();
router.use(authenticateToken, requireRole('admin'));

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_JOURS = 400;
// Un versement peut couvrir des recettes d'avant la période du rapport : on remonte au plus loin
// de ce nombre de jours pour les retrouver.
const RECUL_VERSEMENTS = 62;

const decaler = (date, jours) => {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + jours);
  return d.toISOString().slice(0, 10);
};
const nbJours = (a, b) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000) + 1;

// Même version et même chargement que routes/stock-boissons.js et routes/fournitures.js :
// rechargés dès qu'une saisie y est faite, sur n'importe quel serveur.
const mouvementsBoissons = () => lireVersionne('stock-boissons', async () => {
  const snap = await db.collection('stock_boissons_mouvements').get();
  return snap.docs.map(d => ({ id: d.id, ...d.data() }));
});

// Mêmes clés que routes/fournitures.js : partagées, invalidées par ses écritures.
const fournituresArticles = () => lireVersionne('fournitures-articles', async () => {
  const snap = await db.collection('fournitures_articles').get();
  return snap.docs.map(d => ({ id: d.id, ...d.data() }));
});
const fournituresMouvements = () => lireVersionne('fournitures-mouvements', async () => {
  const snap = await db.collection('fournitures_mouvements').get();
  return snap.docs.map(d => ({ id: d.id, ...d.data() }));
});

router.get('/', async (req, res) => {
  try {
    const { debut, fin } = req.query;
    if (!DATE_RE.test(debut || '') || !DATE_RE.test(fin || '') || debut > fin) {
      return res.status(400).json({ error: 'Période requise : debut et fin au format AAAA-MM-JJ, debut ≤ fin' });
    }
    if (nbJours(debut, fin) > MAX_JOURS) return res.status(400).json({ error: `Période trop longue (${MAX_JOURS} jours max)` });

    const cacheKey = `rentabilite:${debut}:${fin}`;
    const cached = cache.get(cacheKey);
    if (cached) return res.json(cached);

    // Tous les versements (petite collection) : un dépôt fait après la période peut couvrir des
    // jours de la période, et le premier jour couvert marque le début du suivi des versements.
    const tousSnap = await db.collection('versements').get();
    const tousVersements = tousSnap.docs.map(d => ({ id: d.id, ...d.data() })).filter(v => !v.supprime);
    const versements = tousVersements.filter(v => v.date >= debut && v.date <= fin);
    const plusTot = versements.map(v => v.periodeDebut).filter(Boolean).sort()[0];
    const debutLecture = plusTot && plusTot < debut ? (plusTot < decaler(debut, -RECUL_VERSEMENTS) ? decaler(debut, -RECUL_VERSEMENTS) : plusTot) : debut;

    const [factures, depensesSnap, menu, mouvements, foArticles, foMouvements] = await Promise.all([
      listeParPeriode('factures', debutLecture, fin),
      db.collection('depenses').where('date', '>=', debutLecture).where('date', '<=', fin).get(),
      menuEnCache(),
      mouvementsBoissons(),
      fournituresArticles(),
      fournituresMouvements(),
    ]);
    const boissons = menu.filter(m => m.categorie === 'Boissons');
    const result = computeRentabilite({
      factures,
      menu,
      depenses: depensesSnap.docs.map(d => ({ id: d.id, ...d.data() })),
      mouvementsBoissons: mouvements,
      versements,
      tousVersements,
      etatStock: calculerEtat({ boissons, mouvements, debut, fin }),
      etatFournitures: etatFournitures({ articles: foArticles, mouvements: foMouvements, debut, fin }),
      debut, fin,
    });
    cache.set(cacheKey, result, 60_000);
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Prix d'achat de plusieurs boissons d'un coup (tableau « Prix d'achat des boissons »).
router.put('/prix-achat', async (req, res) => {
  try {
    const prix = Array.isArray(req.body?.prix) ? req.body.prix : null;
    if (!prix || !prix.length || prix.length > 300) return res.status(400).json({ error: 'Liste de prix invalide' });
    const menu = new Map((await menuEnCache()).map(m => [m.id, m]));
    const maj = new Date().toISOString().slice(0, 10);
    const batch = db.batch();
    let n = 0;
    for (const p of prix) {
      const m = menu.get(p?.menuItemId);
      if (!m) return res.status(400).json({ error: 'Article inconnu dans le menu' });
      const v = validerPrixAchat(p.prixAchat);
      if (v.error || v.absent) return res.status(400).json({ error: `${m.nom} : prix d'achat invalide` });
      if ((m.prixAchat ?? null) === v.value) continue;
      batch.update(db.collection('menu').doc(m.id), { prixAchat: v.value, prixAchatMaj: maj, updatedAt: new Date().toISOString() });
      n += 1;
    }
    if (n) await batch.commit();
    cache.del('menu:list', 'public:menu');
    cache.delPrefix('rentabilite:');
    res.json({ message: `${n} prix mis à jour`, modifies: n });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
