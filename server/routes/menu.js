const express = require('express');
const { db } = require('../firebase-admin');
const { authenticateToken, requireRole } = require('../middleware/auth');
const cache = require('../utils/cache');
const { menuEnCache } = require('../utils/listes');
const { validerTypeBoisson } = require('../utils/typesBoisson');

const router = express.Router();

// Le menu ne change quasiment jamais dans la journée (contrairement aux commandes) :
// TTL large, invalidé explicitement à chaque écriture ci-dessous.
function invalidate() { cache.del('menu:list', 'public:menu'); cache.delPrefix('rentabilite:'); }

// Prix d'achat (coût d'une bouteille, d'une portion) : sert au calcul de la rentabilité.
// '' / null = inconnu. Retourne { value } ou { error } ; { absent } si le champ n'est pas envoyé.
function validerPrixAchat(v) {
  if (v === undefined) return { absent: true };
  if (v === '' || v === null) return { value: null };
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0 || n > 10_000_000) return { error: "Prix d'achat invalide" };
  return { value: Math.round(n) };
}

// GET /api/menu
router.get('/', authenticateToken, async (req, res) => {
  try {
    // Après un redémarrage de Render, tous les postes rechargent le menu en même temps :
    // une seule lecture Firestore pour tous (voir cache.remember).
    // Le prix d'achat ne regarde que l'admin (marges) : retiré pour les autres postes.
    const menu = await menuEnCache();
    res.json(req.user.role === 'admin' ? menu : menu.map(({ prixAchat, prixAchatMaj, ...m }) => m));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/menu
router.post('/', authenticateToken, requireRole('admin'), async (req, res) => {
  try {
    const { nom, categorie, prix, description, disponible, joursDisponibles } = req.body;
    if (!nom || prix === undefined) {
      return res.status(400).json({ error: 'Nom et prix sont requis' });
    }
    const typeBoisson = validerTypeBoisson(req.body.typeBoisson);
    if (typeBoisson.error) return res.status(400).json({ error: typeBoisson.error });
    const prixAchat = validerPrixAchat(req.body.prixAchat);
    if (prixAchat.error) return res.status(400).json({ error: prixAchat.error });
    const data = {
      prixAchat: prixAchat.value ?? null,
      // Type de boisson (eau, jus, vin…) pour le rapport ; null = déduit du nom.
      typeBoisson: typeBoisson.value ?? null,
      nom: nom.trim(),
      categorie: categorie || 'Plats',
      prix: Number(prix),
      description: description || '',
      disponible: disponible !== false,
      // Jours de la semaine où ce plat apparaît dans le "menu du jour" côté client
      // (ex: ['lundi','mercredi']). Absent ou vide = visible tous les jours.
      joursDisponibles: Array.isArray(joursDisponibles) ? joursDisponibles : [],
      // false = vendu seulement à la caisse (sur place) : masqué de la page de commande client.
      enLigne: req.body.enLigne !== false,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    const ref = await db.collection('menu').add(data);
    invalidate();
    res.status(201).json({ id: ref.id, ...data });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// PUT /api/menu/:id
router.put('/:id', authenticateToken, requireRole('admin'), async (req, res) => {
  try {
    const update = { ...req.body, updatedAt: new Date().toISOString() };
    delete update.id;
    if (update.prix !== undefined) update.prix = Number(update.prix);
    if (update.enLigne !== undefined) update.enLigne = update.enLigne !== false;
    const typeBoisson = validerTypeBoisson(update.typeBoisson);
    if (typeBoisson.error) return res.status(400).json({ error: typeBoisson.error });
    if (!typeBoisson.absent) update.typeBoisson = typeBoisson.value;
    const prixAchat = validerPrixAchat(update.prixAchat);
    if (prixAchat.error) return res.status(400).json({ error: prixAchat.error });
    delete update.prixAchatMaj;
    if (!prixAchat.absent) { update.prixAchat = prixAchat.value; update.prixAchatMaj = new Date().toISOString().slice(0, 10); }
    await db.collection('menu').doc(req.params.id).update(update);
    invalidate();
    res.json({ id: req.params.id, ...update });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// DELETE /api/menu/:id
router.delete('/:id', authenticateToken, requireRole('admin'), async (req, res) => {
  try {
    await db.collection('menu').doc(req.params.id).delete();
    invalidate();
    res.json({ message: 'Plat supprimé' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/menu/seed — plats par défaut
router.post('/seed', authenticateToken, requireRole('admin'), async (req, res) => {
  try {
    const snap = await db.collection('menu').limit(1).get();
    if (!snap.empty) return res.status(409).json({ error: 'Menu déjà initialisé' });

    const plats = [
      { nom: 'Attiéké Poisson',      categorie: 'Plats',    prix: 2000, description: 'Attiéké avec poisson braisé', disponible: true },
      { nom: 'Riz Sauce Arachide',   categorie: 'Plats',    prix: 2500, description: 'Riz gras à la sauce arachide', disponible: true },
      { nom: 'Alloco Poulet',        categorie: 'Plats',    prix: 2500, description: 'Alloco avec poulet braisé', disponible: true },
      { nom: 'Foutou Soupe Graine',  categorie: 'Plats',    prix: 3000, description: 'Foutou banane avec soupe de graine', disponible: true },
      { nom: 'Placali Soupe Graine', categorie: 'Plats',    prix: 2500, description: 'Placali avec soupe de graine', disponible: true },
      { nom: 'Kedjénou Poulet',      categorie: 'Plats',    prix: 4000, description: 'Poulet kedjénou sauce tomate', disponible: true },
      { nom: 'Salade Mixte',         categorie: 'Entrées',  prix: 1500, description: 'Salade composée', disponible: true },
      { nom: 'Beignets Haricots',    categorie: 'Entrées',  prix: 500,  description: 'Beignets de haricots chauds', disponible: true },
      { nom: 'Eau Minérale 0.5L',    categorie: 'Boissons', prix: 500,  description: '', disponible: true },
      { nom: 'Coca-Cola',            categorie: 'Boissons', prix: 700,  description: '', disponible: true },
      { nom: 'Jus de Bissap',        categorie: 'Boissons', prix: 500,  description: 'Jus de bissap frais', disponible: true },
      { nom: 'Bière Locale',         categorie: 'Boissons', prix: 1000, description: '', disponible: true },
      { nom: 'Gâteau Maison',        categorie: 'Desserts', prix: 1000, description: 'Gâteau fait maison', disponible: true },
      { nom: 'Salade de Fruits',     categorie: 'Desserts', prix: 800,  description: '', disponible: true },
    ];

    const batch = db.batch();
    for (const p of plats) {
      const ref = db.collection('menu').doc();
      batch.set(ref, { ...p, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() });
    }
    await batch.commit();
    invalidate();
    res.json({ message: `${plats.length} plats créés` });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
module.exports.validerPrixAchat = validerPrixAchat;
