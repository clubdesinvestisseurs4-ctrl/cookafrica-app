// Dépenses quotidiennes. L'admin voit et gère tout. La caissière (2026-12-05, pour déléguer la
// saisie) peut ENREGISTRER une dépense d'aujourd'hui ou d'hier et voir celles de ces deux jours —
// ni modification, ni suppression, ni autre période.
// Une dépense n'est jamais effacée : DELETE la marque `supprimee` et chaque création,
// modification ou suppression est tracée dans son `historique` (voir utils/depenses.js).
const express = require('express');
const { db } = require('../firebase-admin');
const { authenticateToken, requireRole } = require('../middleware/auth');
const cache = require('../utils/cache');
const { validateDepense, entreeHistorique } = require('../utils/depenses');
const { cleArticle } = require('../utils/rentabilite');

const router = express.Router();
// 2026-12-06 : réservé à l'admin (la caissière ne voit plus les dépenses). Les règles caissière
// ci-dessous restent en place : remettre 'caissiere' ici suffit pour lui rouvrir la saisie.
router.use(authenticateToken, requireRole('admin'));
const adminSeul = requireRole('admin');

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function invalidate() {
  cache.delPrefix('depenses:');
  cache.delPrefix('stats:bilan:');
  cache.delPrefix('rentabilite:');
}

function todayUtc(now = new Date()) {
  return now.toISOString().split('T')[0];
}

function hierUtc(now = new Date()) {
  return new Date(now.getTime() - 86_400_000).toISOString().split('T')[0];
}

// GET /api/depenses/articles — produits déjà achetés (180 derniers jours), pour proposer le même
// nom, la même unité et le dernier prix à la saisie : sans noms cohérents (« Tomate » / « tomates
// fraîches »), impossible de comparer les prix d'un achat à l'autre.
router.get('/articles', async (_req, res) => {
  try {
    const articles = await cache.remember('depenses:articles', 10 * 60_000, async () => {
      const depuis = new Date(Date.now() - 180 * 86_400_000).toISOString().slice(0, 10);
      const snap = await db.collection('depenses').where('date', '>=', depuis).get();
      const parNom = new Map();
      const fournisseurs = new Map();
      snap.docs.map(d => d.data()).filter(d => !d.supprimee)
        .sort((a, b) => a.date.localeCompare(b.date))
        .forEach(d => {
          if (d.fournisseur) fournisseurs.set(d.fournisseur.toLowerCase(), d.fournisseur);
          for (const l of d.lignes || []) {
            const cle = cleArticle(l.article);
            const prev = parNom.get(cle);
            parNom.set(cle, { article: l.article, unite: l.unite ?? prev?.unite ?? null, dernierPrix: l.prixUnitaire ?? prev?.dernierPrix ?? null, categorie: d.categorie, nb: (prev?.nb || 0) + 1 });
          }
        });
      // Articles des fournitures proposés aussi : même nom des deux côtés, le rapport « Coût par
      // élément » (Rentabilité) les rapproche automatiquement.
      const foSnap = await db.collection('fournitures_articles').get();
      foSnap.docs.map(d => d.data()).filter(a => a.actif !== false && a.nom).forEach(a => {
        const cle = cleArticle(a.nom);
        if (!parNom.has(cle)) parNom.set(cle, { article: a.nom, unite: a.unite || null, dernierPrix: null, categorie: null, nb: 0 });
      });
      return {
        articles: [...parNom.values()].sort((a, b) => b.nb - a.nb || a.article.localeCompare(b.article, 'fr')),
        fournisseurs: [...fournisseurs.values()].sort((a, b) => a.localeCompare(b, 'fr')),
      };
    });
    res.json(articles);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/depenses?debut=AAAA-MM-JJ&fin=AAAA-MM-JJ[&supprimees=1]
// Un seul filtre de plage sur `date` (pas d'index composite requis) ; les dépenses
// supprimées sont retirées en mémoire, sauf demande explicite (consultation de l'historique).
router.get('/', async (req, res) => {
  try {
    let { debut, fin, supprimees } = req.query;
    if (req.user.role !== 'admin') { debut = hierUtc(); fin = todayUtc(); supprimees = undefined; }
    if ((debut && !DATE_RE.test(debut)) || (fin && !DATE_RE.test(fin))) {
      return res.status(400).json({ error: 'Date invalide (format attendu AAAA-MM-JJ)' });
    }

    const cacheKey = `depenses:${debut || ''}:${fin || ''}`;
    let all = cache.get(cacheKey);
    if (!all) {
      let q = db.collection('depenses');
      if (debut) q = q.where('date', '>=', debut);
      if (fin)   q = q.where('date', '<=', fin);
      const snap = await q.get();
      all = snap.docs.map(d => ({ id: d.id, ...d.data() }));
      cache.set(cacheKey, all, 60_000);
    }

    const depenses = (supprimees === '1' ? all : all.filter(d => !d.supprimee))
      .sort((a, b) => b.date.localeCompare(a.date) || (b.createdAt || '').localeCompare(a.createdAt || ''));
    const total = depenses.filter(d => !d.supprimee).reduce((s, d) => s + (d.montant || 0), 0);
    res.json({ depenses, total });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/depenses
router.post('/', async (req, res) => {
  try {
    const now = new Date();
    const { data, error } = validateDepense(req.body, { today: todayUtc(now) });
    if (error) return res.status(400).json({ error });
    if (req.user.role !== 'admin' && data.date < hierUtc(now)) {
      return res.status(403).json({ error: "Seul l'administrateur peut saisir une dépense de plus d'un jour" });
    }

    const doc = {
      ...data,
      supprimee: false,
      createdBy: req.user.username,
      createdByNom: req.user.nom || req.user.username,
      createdAt: now.toISOString(),
      updatedAt: now.toISOString(),
      historique: [entreeHistorique('creation', req.user, now)],
    };
    const ref = await db.collection('depenses').add(doc);
    invalidate();
    res.status(201).json({ id: ref.id, ...doc });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// PUT /api/depenses/:id — modification partielle, valeurs précédentes gardées dans l'historique.
router.put('/:id', adminSeul, async (req, res) => {
  try {
    const now = new Date();
    const { data, error } = validateDepense(req.body, { partiel: true, today: todayUtc(now) });
    if (error) return res.status(400).json({ error });

    const ref = db.collection('depenses').doc(req.params.id);
    const snap = await ref.get();
    if (!snap.exists) return res.status(404).json({ error: 'Dépense introuvable' });
    const existing = snap.data();
    if (existing.supprimee) return res.status(400).json({ error: 'Dépense supprimée, modification impossible' });

    const update = {
      ...data,
      updatedAt: now.toISOString(),
      historique: [...(existing.historique || []), entreeHistorique('modification', req.user, now, existing, data)],
    };
    await ref.update(update);
    invalidate();
    res.json({ id: req.params.id, ...existing, ...update });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// DELETE /api/depenses/:id — suppression "douce" : retirée des listes et des totaux, mais
// conservée en base avec qui l'a supprimée et quand (la confirmation se fait côté client).
router.delete('/:id', adminSeul, async (req, res) => {
  try {
    const now = new Date();
    const ref = db.collection('depenses').doc(req.params.id);
    const snap = await ref.get();
    if (!snap.exists) return res.status(404).json({ error: 'Dépense introuvable' });
    const existing = snap.data();
    if (existing.supprimee) return res.status(400).json({ error: 'Dépense déjà supprimée' });

    await ref.update({
      supprimee: true,
      supprimeeBy: req.user.username,
      supprimeeAt: now.toISOString(),
      updatedAt: now.toISOString(),
      historique: [...(existing.historique || []), entreeHistorique('suppression', req.user, now)],
    });
    invalidate();
    res.json({ message: 'Dépense supprimée' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
