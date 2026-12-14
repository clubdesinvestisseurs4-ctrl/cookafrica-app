// Stock des fournitures (mouchoirs, Omo, savon liquide…) — voir utils/fournitures.js.
// Admin et caissière saisissent ; seul l'admin gère la liste des articles.
//   GET    /api/fournitures/articles                    → liste (y compris retirés : actif=false)
//   POST   /api/fournitures/articles                    → { nom, unite, categorie, seuil }   (admin)
//   PUT    /api/fournitures/articles/:id                → idem, ou { actif: false|true }      (admin)
//   GET    /api/fournitures/etat?debut=&fin=            → stock, rythme, jour par jour, alertes
//   GET    /api/fournitures/alertes                     → articles à racheter aujourd'hui
//   GET    /api/fournitures/mouvements?debut=&fin=      → saisies
//   POST   /api/fournitures/mouvements                  → { date, sens, motif, note, lignes[] }
//   PUT    /api/fournitures/mouvements/:id              → modifie (l'ancienne version est gardée)
//   DELETE /api/fournitures/mouvements/:id              → suppression douce
// Chaque saisie recalcule le stock du jour : un article qui passe « presque fini » ou « épuisé »
// déclenche une notification (cloche de l'admin), une seule fois au moment où il bascule.
const express = require('express');
const { db, FieldValue } = require('../firebase-admin');
const { authenticateToken, requireRole } = require('../middleware/auth');
const { lireVersionne, marquerModifie } = require('../utils/cacheVersionne');
const eventBus = require('../utils/eventBus');
const { pushNotification } = require('../utils/notifications');
const {
  validerArticle, validerMouvement, calculerEtat, nouvellesAlertes, MAX_JOURS_DETAIL, ARTICLES_COURANTS,
} = require('../utils/fournitures');

const router = express.Router();
router.use(authenticateToken, requireRole('admin', 'caissiere'));

const ARTICLES = 'fournitures_articles';
const MOUVEMENTS = 'fournitures_mouvements';
// Numéros de version partagés par tous les serveurs (voir utils/cacheVersionne.js).
const V_ARTICLES = 'fournitures-articles';
const V_MOUVEMENTS = 'fournitures-mouvements';
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const today = () => new Date().toISOString().slice(0, 10);

const tousArticles = () => lireVersionne(V_ARTICLES, async () => {
  const snap = await db.collection(ARTICLES).get();
  return snap.docs.map(d => ({ id: d.id, ...d.data() }));
});
const tousMouvements = () => lireVersionne(V_MOUVEMENTS, async () => {
  const snap = await db.collection(MOUVEMENTS).get();
  return snap.docs.map(d => ({ id: d.id, ...d.data() }));
});

async function etatDuJour() {
  const [articles, mouvements] = await Promise.all([tousArticles(), tousMouvements()]);
  return calculerEtat({ articles, mouvements, debut: today(), fin: today() });
}

const unitePluriel = (q, unite) => `${String(q).replace('.', ',')} ${unite}${q > 1 && !/[sx]$/.test(unite) ? 's' : ''}`;

// Après une écriture : notifie les articles qui viennent de passer en alerte.
async function signalerBascules(avant, auteur) {
  const apres = await etatDuJour();
  const nouvelles = nouvellesAlertes(avant, apres);
  const epuises = nouvelles.filter(l => l.niveau === 'rupture');
  const bas = nouvelles.filter(l => l.niveau === 'bas');
  if (epuises.length) {
    pushNotification({
      type: 'danger', icon: 'exclamation-circle',
      titre: 'Fournitures épuisées',
      message: `Plus rien : ${epuises.map(l => l.nom).join(', ')}`,
      createdBy: auteur,
    });
  }
  if (bas.length) {
    pushNotification({
      type: 'warning', icon: 'pump-soap',
      titre: 'Fournitures presque finies',
      message: bas.map(l => `${l.nom} (${unitePluriel(l.stockFin, l.unite)}${l.joursRestants !== null ? `, ≈ ${l.joursRestants} j` : ''})`).join(', '),
      createdBy: auteur,
    });
  }
  eventBus.emit('fournitures');
  return nouvelles.map(l => ({ articleId: l.articleId, nom: l.nom, niveau: l.niveau }));
}

function lirePeriode(q) {
  const debut = q.debut || today();
  const fin = q.fin || debut;
  if (!DATE_RE.test(debut) || !DATE_RE.test(fin) || debut > fin) return null;
  return { debut, fin };
}

// ── Articles ───────────────────────────────────────────

router.get('/articles', async (req, res) => {
  try {
    res.json((await tousArticles()).slice().sort((a, b) => a.nom.localeCompare(b.nom, 'fr')));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

const nomPris = (articles, nom, saufId) =>
  articles.some(a => a.id !== saufId && a.actif !== false && a.nom.toLowerCase() === nom.toLowerCase());

router.post('/articles', requireRole('admin'), async (req, res) => {
  try {
    const { data, error } = validerArticle(req.body);
    if (error) return res.status(400).json({ error });
    if (nomPris(await tousArticles(), data.nom)) return res.status(409).json({ error: `${data.nom} existe déjà` });
    const doc = { ...data, actif: true, createdBy: req.user.username, createdAt: new Date().toISOString() };
    const ref = await db.collection(ARTICLES).add(doc);
    await marquerModifie(V_ARTICLES);
    eventBus.emit('fournitures');
    res.status(201).json({ id: ref.id, ...doc });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Ajoute la liste de départ (ARTICLES_COURANTS), sauf les noms déjà suivis.
router.post('/articles/courants', requireRole('admin'), async (req, res) => {
  try {
    const existants = await tousArticles();
    const nouveaux = ARTICLES_COURANTS.filter(a => !nomPris(existants, a.nom));
    const now = new Date().toISOString();
    const batch = db.batch();
    nouveaux.forEach(a => batch.set(db.collection(ARTICLES).doc(), { ...a, actif: true, createdBy: req.user.username, createdAt: now }));
    if (nouveaux.length) await batch.commit();
    await marquerModifie(V_ARTICLES);
    eventBus.emit('fournitures');
    res.status(201).json({ ajoutes: nouveaux.length });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.put('/articles/:id', requireRole('admin'), async (req, res) => {
  try {
    const ref = db.collection(ARTICLES).doc(req.params.id);
    const snap = await ref.get();
    if (!snap.exists) return res.status(404).json({ error: 'Article introuvable' });
    let maj;
    if (Object.keys(req.body || {}).length === 1 && typeof req.body.actif === 'boolean') {
      maj = { actif: req.body.actif };
    } else {
      const { data, error } = validerArticle(req.body);
      if (error) return res.status(400).json({ error });
      if (nomPris(await tousArticles(), data.nom, req.params.id)) return res.status(409).json({ error: `${data.nom} existe déjà` });
      maj = data;
    }
    const avant = await etatDuJour();
    await ref.update({ ...maj, modifieBy: req.user.username, modifieAt: new Date().toISOString() });
    await marquerModifie(V_ARTICLES);
    // Un seuil relevé peut faire passer un article en alerte.
    const alertes = await signalerBascules(avant, req.user.username);
    res.json({ id: ref.id, ...snap.data(), ...maj, alertes });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── État et alertes ────────────────────────────────────

router.get('/etat', async (req, res) => {
  try {
    const p = lirePeriode(req.query);
    if (!p) return res.status(400).json({ error: 'Période invalide' });
    const [articles, mouvements] = await Promise.all([tousArticles(), tousMouvements()]);
    const etat = calculerEtat({ articles, mouvements, ...p });
    res.json({ ...etat, maxJoursDetail: MAX_JOURS_DETAIL });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.get('/alertes', async (req, res) => {
  try {
    const etat = await etatDuJour();
    res.json(etat.alertes.map(l => ({
      articleId: l.articleId, nom: l.nom, unite: l.unite, stock: l.stockFin, seuil: l.seuil,
      joursRestants: l.joursRestants, niveau: l.niveau,
    })));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── Mouvements ─────────────────────────────────────────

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

const articlesActifs = async () => new Map((await tousArticles()).filter(a => a.actif !== false).map(a => [a.id, a]));

router.post('/mouvements', async (req, res) => {
  try {
    const { data, error } = validerMouvement(req.body, await articlesActifs(), today());
    if (error) return res.status(400).json({ error });
    const avant = await etatDuJour();
    const doc = {
      ...data, supprime: false,
      createdBy: req.user.username, createdByNom: req.user.nom || req.user.username, createdAt: new Date().toISOString(),
    };
    const ref = await db.collection(MOUVEMENTS).add(doc);
    await marquerModifie(V_MOUVEMENTS);
    const alertes = await signalerBascules(avant, req.user.username);
    res.status(201).json({ id: ref.id, ...doc, alertes });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.put('/mouvements/:id', async (req, res) => {
  try {
    const ref = db.collection(MOUVEMENTS).doc(req.params.id);
    const snap = await ref.get();
    if (!snap.exists || snap.data().supprime) return res.status(404).json({ error: 'Saisie introuvable' });
    // Un article retiré depuis reste modifiable dans une ancienne saisie.
    const avantDoc = snap.data();
    const articles = await articlesActifs();
    for (const a of await tousArticles()) if ((avantDoc.lignes || []).some(l => l.articleId === a.id)) articles.set(a.id, a);
    const { data, error } = validerMouvement(req.body, articles, today());
    if (error) return res.status(400).json({ error });
    const avant = await etatDuJour();
    const ancienne = {
      date: avantDoc.date, sens: avantDoc.sens, motif: avantDoc.motif, note: avantDoc.note || '', lignes: avantDoc.lignes || [],
      remplaceePar: req.user.username, remplaceeLe: new Date().toISOString(),
    };
    const maj = {
      ...data,
      modifieBy: req.user.username, modifieByNom: req.user.nom || req.user.username, modifieAt: new Date().toISOString(),
      versionsPrecedentes: FieldValue.arrayUnion(ancienne),
    };
    await ref.update(maj);
    await marquerModifie(V_MOUVEMENTS);
    const alertes = await signalerBascules(avant, req.user.username);
    res.json({ id: ref.id, ...avantDoc, ...data, modifieAt: maj.modifieAt, alertes });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.delete('/mouvements/:id', async (req, res) => {
  try {
    const ref = db.collection(MOUVEMENTS).doc(req.params.id);
    const snap = await ref.get();
    if (!snap.exists) return res.status(404).json({ error: 'Saisie introuvable' });
    // Déjà supprimée (double clic, écran pas encore à jour) : ce n'est pas une erreur.
    if (snap.data().supprime) {
      await marquerModifie(V_MOUVEMENTS);
      return res.json({ message: 'Saisie déjà supprimée' });
    }
    const avant = await etatDuJour();
    await ref.update({ supprime: true, supprimeBy: req.user.username, supprimeAt: new Date().toISOString() });
    await marquerModifie(V_MOUVEMENTS);
    await signalerBascules(avant, req.user.username);
    res.json({ message: 'Saisie supprimée' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
