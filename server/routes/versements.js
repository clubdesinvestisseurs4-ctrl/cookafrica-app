// Versements en banque — voir utils/versements.js.
//   GET    /api/versements?debut=&fin=   → liste (admin : toute période ; caissière : hier et aujourd'hui)
//   GET    /api/versements/a-verser?debut=&fin= → espèces encaissées de ces jours (à verser), 62 jours max
//   POST   /api/versements               → { date, reference, montant, banque, periodeDebut, periodeFin, note }
//   PUT    /api/versements/:id           → modification (admin), anciennes valeurs dans l'historique
//   DELETE /api/versements/:id           → suppression douce (admin)
const express = require('express');
const { db } = require('../firebase-admin');
const { authenticateToken, requireRole } = require('../middleware/auth');
const cache = require('../utils/cache');
const { validerVersement, especesAVerser, entreeHistorique } = require('../utils/versements');
const { listeParPeriode } = require('../utils/listes');

const router = express.Router();
// 2026-12-06 : réservé à l'admin (la caissière ne voit plus les versements). Les règles caissière
// ci-dessous restent en place : remettre 'caissiere' ici suffit pour lui rouvrir la saisie.
router.use(authenticateToken, requireRole('admin'));
const adminSeul = requireRole('admin');

const COLL = 'versements';
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const today = (now = new Date()) => now.toISOString().slice(0, 10);
const hier = (now = new Date()) => new Date(now.getTime() - 86_400_000).toISOString().slice(0, 10);

function invalidate() {
  cache.delPrefix('versements:');
  cache.delPrefix('rentabilite:');
}

router.get('/', async (req, res) => {
  try {
    let { debut, fin } = req.query;
    if (req.user.role !== 'admin') { debut = hier(); fin = today(); }
    if (!DATE_RE.test(debut || '') || !DATE_RE.test(fin || '') || debut > fin) {
      return res.status(400).json({ error: 'Période requise : debut et fin au format AAAA-MM-JJ' });
    }
    const liste = await cache.remember(`versements:${debut}:${fin}`, 60_000, async () => {
      const snap = await db.collection(COLL).where('date', '>=', debut).where('date', '<=', fin).get();
      return snap.docs.map(d => ({ id: d.id, ...d.data() }));
    });
    const versements = liste.filter(v => !v.supprime)
      .sort((a, b) => b.date.localeCompare(a.date) || String(b.createdAt).localeCompare(String(a.createdAt)));
    res.json({ versements, total: versements.reduce((s, v) => s + (v.montant || 0), 0) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Affiché dans le formulaire : combien doit être versé pour les jours choisis.
router.get('/a-verser', async (req, res) => {
  try {
    const { debut, fin } = req.query;
    if (!DATE_RE.test(debut || '') || !DATE_RE.test(fin || '') || debut > fin) {
      return res.status(400).json({ error: 'Période requise : debut et fin au format AAAA-MM-JJ' });
    }
    if ((new Date(fin) - new Date(debut)) / 86_400_000 > 62) return res.status(400).json({ error: 'Période trop longue (62 jours max)' });
    const factures = await listeParPeriode('factures', debut, fin);
    res.json(especesAVerser(factures, debut, fin));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/', async (req, res) => {
  try {
    const now = new Date();
    const { data, error } = validerVersement(req.body, { today: today(now) });
    if (error) return res.status(400).json({ error });
    if (req.user.role !== 'admin' && data.date < hier(now)) {
      return res.status(403).json({ error: 'Seul l\'administrateur peut saisir un versement de plus d\'un jour' });
    }
    // Même bordereau saisi deux fois (double clic, deux postes) : refusé.
    const doublon = await db.collection(COLL).where('reference', '==', data.reference).get();
    if (doublon.docs.some(d => !d.data().supprime)) {
      return res.status(409).json({ error: `Le versement ${data.reference} est déjà enregistré` });
    }
    const doc = {
      ...data, supprime: false,
      createdBy: req.user.username, createdByNom: req.user.nom || req.user.username,
      createdAt: now.toISOString(), updatedAt: now.toISOString(),
      historique: [entreeHistorique('creation', req.user, now)],
    };
    const ref = await db.collection(COLL).add(doc);
    invalidate();
    res.status(201).json({ id: ref.id, ...doc });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.put('/:id', adminSeul, async (req, res) => {
  try {
    const now = new Date();
    const ref = db.collection(COLL).doc(req.params.id);
    const snap = await ref.get();
    if (!snap.exists || snap.data().supprime) return res.status(404).json({ error: 'Versement introuvable' });
    const avant = snap.data();
    // Les jours couverts se valident avec la date du versement : on complète avec l'existant.
    const { data, error } = validerVersement({ date: avant.date, ...req.body }, { partiel: true, today: today(now) });
    if (error) return res.status(400).json({ error });
    const maj = {
      ...data, updatedAt: now.toISOString(),
      historique: [...(avant.historique || []), entreeHistorique('modification', req.user, now, avant, data)],
    };
    await ref.update(maj);
    invalidate();
    res.json({ id: ref.id, ...avant, ...maj });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.delete('/:id', adminSeul, async (req, res) => {
  try {
    const now = new Date();
    const ref = db.collection(COLL).doc(req.params.id);
    const snap = await ref.get();
    if (!snap.exists || snap.data().supprime) return res.status(404).json({ error: 'Versement introuvable' });
    await ref.update({
      supprime: true, supprimeBy: req.user.username, supprimeAt: now.toISOString(), updatedAt: now.toISOString(),
      historique: [...(snap.data().historique || []), entreeHistorique('suppression', req.user, now)],
    });
    invalidate();
    res.json({ message: 'Versement supprimé' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
