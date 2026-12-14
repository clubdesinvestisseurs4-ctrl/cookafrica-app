const express = require('express');
const { db } = require('../firebase-admin');
const { authenticateToken, requireRole } = require('../middleware/auth');
const { pushNotification } = require('../utils/notifications');
const cache    = require('../utils/cache');
const eventBus = require('../utils/eventBus');
const { createFactureFromCommande } = require('../utils/factures');
const { formatMontant } = require('../utils/currency');
const { modeApresFacture, supplementApresFacture, stocksDuJour } = require('../utils/commandes');
const { listeParPeriode, LISTE_TTL, avecCategoriesDuMenu } = require('../utils/listes');
const { modeDeFacture, estSupplement } = require('../utils/bilan');
const { controlerBaisses } = require('../utils/discountPin');

// Baisse de prix acceptée avec le code : l'admin est prévenu (cloche), article par article.
function signalerBaisses(baisses, facture, user) {
  if (!baisses.length) return;
  pushNotification({
    type: 'warning', icon: 'tag',
    titre: `Prix baissé avec le code — ${facture.numero}`,
    message: `${baisses.map(b => `${b.nom} : ${formatMontant(b.tarif)} → ${formatMontant(b.prix)}`).join(', ')} (par ${user.nom || user.username})`,
    createdBy: user.username,
  });
}

const router = express.Router();

// Commandes des factures listées : la liste de la période (déjà en cache, une facture porte
// la date de sa commande), complétée par une lecture directe des rares commandes absentes.
async function commandesDesFactures(factures, debut, fin) {
  const commandesById = new Map();
  (await listeParPeriode('commandes', debut, fin)).forEach(c => commandesById.set(c.id, c));
  const manquantes = [...new Set(factures.map(f => f.commandeId).filter(id => id && !commandesById.has(id)))];
  for (let i = 0; i < manquantes.length; i += 100) {
    const refs = manquantes.slice(i, i + 100).map(id => db.collection('commandes').doc(id));
    (await db.getAll(...refs)).forEach(d => { if (d.exists) commandesById.set(d.id, { id: d.id, ...d.data() }); });
  }
  return commandesById;
}

// À appeler après chaque écriture. Les listes `factures:list*` / `commandes:list*` ne sont plus vidées ici : chaque
// écriture les met à jour en mémoire (voir firebase-admin.js). Exception : les écritures
// en lot (batch), qui ne passent pas par ce branchement — voir repair-numeros.
function invalidate() {
  cache.del('stats:dashboard', 'stats:notifications', 'commandes:actives-anterieures');
  cache.delPrefix('stats:bilan:'); // un paiement change les entrées du bilan
}

// GET /api/factures
router.get('/', authenticateToken, async (req, res) => {
  try {
    const { debut, fin, statut } = req.query;

    // Jour ou période : filtre Firestore sur `date`, listes tenues à jour à l'écriture
    // (voir utils/listes.js). Sans période : les 300 plus récentes — c'est ce que les
    // pages Commandes et Commandes en ligne demandaient à CHAQUE rafraîchissement SSE
    // jusqu'au 2026-11-04, première cause de consommation du quota de lectures.
    const all = debut && fin
      ? await listeParPeriode('factures', debut, fin)
      : await cache.remember('factures:list', LISTE_TTL, async () => {
        const snap = await db.collection('factures').orderBy('createdAt', 'desc').limit(300).get();
        return snap.docs.map(d => ({ id: d.id, ...d.data() }));
      });

    let factures = all.filter(f => !f.type || f.type === 'facture');
    if (debut)  factures = factures.filter(f => f.date >= debut);
    if (fin)    factures = factures.filter(f => f.date <= fin);
    if (statut) factures = factures.filter(f => f.statut === statut);

    // Sur place / à emporter de chaque facture = celui de sa commande, avec EXACTEMENT la
    // règle du rapport (utils/bilan.js) : la page Facturation et le rapport comptent les
    // mêmes emportés. Seulement pour une période (la page Facturation en donne toujours une) :
    // les appels sans période (300 dernières, rafraîchis souvent) ne doivent pas relire
    // 300 commandes à chaque fois.
    if (!(debut && fin)) return res.json(factures);
    const commandesById = await commandesDesFactures(factures, debut, fin);
    res.json(factures.map(f => ({
      ...f,
      modeConsommation: modeDeFacture(f, commandesById),
      supplement: estSupplement(commandesById.get(f.commandeId)),
    })));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/factures/:id
router.get('/:id', authenticateToken, async (req, res) => {
  try {
    const cached = cache.get('factures:list');
    if (cached) {
      const found = cached.find(f => f.id === req.params.id);
      if (found) return res.json(found);
    }
    const doc = await db.collection('factures').doc(req.params.id).get();
    if (!doc.exists) return res.status(404).json({ error: 'Facture introuvable' });
    res.json({ id: doc.id, ...doc.data() });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/factures/repair-numeros — corrige les numéros invalides (FACT-0NaN) en base
router.post('/repair-numeros', authenticateToken, requireRole('admin'), async (req, res) => {
  try {
    const allSnap = await db.collection('factures').orderBy('createdAt', 'asc').get();

    let maxNum = 0;
    const broken = [];

    allSnap.docs.forEach(doc => {
      const data = doc.data();
      // Ignorer les bons cuisine/bar — ils ont leurs propres formats
      if (data.type && data.type !== 'facture') return;
      const numero = data.numero || '';
      if (!numero.startsWith('FACT-')) return;
      const n = parseInt(numero.slice(5), 10);
      if (!isNaN(n)) {
        if (n > maxNum) maxNum = n;
      } else {
        broken.push({ id: doc.id, oldNumero: numero });
      }
    });

    if (broken.length === 0) {
      return res.json({ message: 'Aucune facture à réparer.', details: [] });
    }

    const batch = db.batch();
    const details = [];
    for (const item of broken) {
      maxNum++;
      const newNumero = `FACT-${String(maxNum).padStart(4, '0')}`;
      batch.update(db.collection('factures').doc(item.id), { numero: newNumero });
      details.push({ id: item.id, ancien: item.oldNumero, nouveau: newNumero });
    }
    await batch.commit();
    cache.delPrefix('factures:list'); // écriture en lot : non suivie par patchDoc

    // Resynchronise le compteur (utils/factures.js) sur ce nouveau maximum : sinon la
    // prochaine facture normale pourrait reprendre un numéro qu'on vient d'attribuer
    // ici, ce scan ayant tourné indépendamment du compteur.
    const counterRef = db.collection('counters').doc('factures');
    await db.runTransaction(async (tx) => {
      const doc = await tx.get(counterRef);
      const current = doc.data()?.value || 0;
      if (maxNum > current) tx.set(counterRef, { value: maxNum }, { merge: true });
    });

    invalidate();

    res.json({ message: `${broken.length} facture(s) réparée(s)`, details });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/factures — générer manuellement une facture depuis une commande
router.post('/', authenticateToken, requireRole('admin', 'caissiere', 'caissier-en-ligne'), async (req, res) => {
  try {
    const { commandeId, modePaiement } = req.body;
    if (!commandeId) return res.status(400).json({ error: 'commandeId requis' });

    const cmdDoc = await db.collection('commandes').doc(commandeId).get();
    if (!cmdDoc.exists) return res.status(404).json({ error: 'Commande introuvable' });

    const commande = cmdDoc.data();
    if (commande.statut !== 'en-preparation') {
      return res.status(400).json({ error: 'La commande doit d\'abord être envoyée à la facturation' });
    }

    const result = await createFactureFromCommande(db, commande, commandeId, {
      modePaiement,
      createdBy: req.user.username,
      caissiereName: req.user.nom || req.user.username || '',
    });
    if (result.error) return res.status(409).json({ error: result.error });
    const { facture } = result;

    invalidate();
    eventBus.emit('factures');
    eventBus.emit('commandes');

    pushNotification({
      type: 'success', icon: 'receipt',
      titre: `Facture ${facture.numero} générée`,
      message: `${commande.numero} – Total: ${formatMontant(facture.total)}`,
      createdBy: req.user.username,
    });

    res.status(201).json(facture);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// PUT /api/factures/:id/pay — enregistrer le paiement
// La caissière peut monter un prix librement ; le baisser sous le tarif du menu demande le
// code admin (discountPin, voir utils/discountPin.js — remis le 2026-12-14). L'admin est libre.
router.put('/:id/pay', authenticateToken, requireRole('admin', 'caissiere', 'caissier-en-ligne'), async (req, res) => {
  try {
    const { modePaiement, items, discountPin } = req.body;
    const docRef = db.collection('factures').doc(req.params.id);
    const doc = await docRef.get();
    if (!doc.exists) return res.status(404).json({ error: 'Facture introuvable' });

    const facture = doc.data();
    if (facture.statut === 'payee') return res.status(400).json({ error: 'Facture déjà payée' });

    const now = new Date();
    const update = {
      statut: 'payee',
      reste: 0,
      modePaiement: modePaiement || facture.modePaiement,
      caissiereName: req.user.nom || req.user.username || '',
      updatedAt: now.toISOString(),
    };

    let finalItems = facture.items || [];
    let controle = { baisses: [] };

    if (Array.isArray(items) && items.length > 0) {
      const mappedItems = await avecCategoriesDuMenu(items.map(i => ({
        menuItemId: i.menuItemId || '',
        nom: i.nom,
        prix: Number(i.prix),
        quantite: Number(i.quantite),
        sousTotal: Number(i.prix) * Number(i.quantite),
        categorie: i.categorie || '',
      })));

      controle = await controlerBaisses({ user: req.user, items: mappedItems, avant: facture.items, discountPin });
      if (controle.refus) return res.status(403).json(controle.refus);

      finalItems = mappedItems;
      update.items = mappedItems;
      update.total = mappedItems.reduce((s, i) => s + i.sousTotal, 0);
    }

    await docRef.update(update);
    invalidate();
    eventBus.emit('factures');
    eventBus.emit('commandes');
    eventBus.emit('stocks');

    // Déduire les articles du stock journalier
    const factureDate = facture.date || now.toISOString().split('T')[0];
    const fiches = await stocksDuJour(db, factureDate); // évite une lecture par article sans fiche
    for (const item of finalItems) {
      if (!item.menuItemId || !fiches.has(`${item.menuItemId}_${factureDate}`)) continue;
      const stockRef = db.collection('stocks_plats').doc(`${item.menuItemId}_${factureDate}`);
      const platDoc = await stockRef.get();
      if (platDoc.exists) {
        const restante = platDoc.data().quantiteRestante || 0;
        await stockRef.update({
          quantiteRestante: Math.max(0, restante - (item.quantite || 1)),
          updatedAt: now.toISOString(),
        });
      }
    }

    // Marquer la commande comme servie (et ajuster son mode automatique si des
    // articles ont été ajoutés sur la facture — voir modeApresFacture)
    if (facture.commandeId) {
      const cmdDoc = await db.collection('commandes').doc(facture.commandeId).get();
      if (cmdDoc.exists && !['servie', 'annulee'].includes(cmdDoc.data().statut)) {
        await db.collection('commandes').doc(facture.commandeId).update({
          statut: 'servie',
          ...modeApresFacture(cmdDoc.data(), finalItems),
          ...supplementApresFacture(cmdDoc.data(), finalItems),
          updatedAt: now.toISOString(),
        });
      }
    }

    const finalTotal = update.total ?? facture.total;

    pushNotification({
      type: 'success', icon: 'money-bill-wave',
      titre: 'Paiement enregistré',
      message: `${facture.numero} – ${formatMontant(finalTotal)} encaissés`,
      createdBy: req.user.username,
    });
    signalerBaisses(controle.baisses, facture, req.user);

    res.json({
      id: req.params.id, ...facture, ...update, items: finalItems, total: finalTotal,
      ...(controle.validUntil ? { discountValidUntil: controle.validUntil } : {}),
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/factures/:id/edit-items — caissière (ou admin) : modifie les articles d'une
// facture non encore payée (prix, quantités, ajout/suppression). Baisser un prix sous le
// tarif du menu demande le code admin, comme à l'encaissement (voir /pay).
router.post('/:id/edit-items', authenticateToken, requireRole('admin', 'caissiere', 'caissier-en-ligne'), async (req, res) => {
  try {
    const { items, discountPin } = req.body;
    if (!Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ error: 'La facture doit contenir au moins un article' });
    }

    const docRef = db.collection('factures').doc(req.params.id);
    const doc = await docRef.get();
    if (!doc.exists) return res.status(404).json({ error: 'Facture introuvable' });

    const facture = doc.data();
    if (facture.statut === 'payee') {
      return res.status(400).json({ error: 'Facture déjà payée, modification impossible' });
    }

    const mappedItems = await avecCategoriesDuMenu(items.map(i => ({
      menuItemId: i.menuItemId || '',
      nom: i.nom,
      prix: Number(i.prix),
      quantite: Number(i.quantite),
      sousTotal: Number(i.prix) * Number(i.quantite),
      categorie: i.categorie || '',
    })));

    const controle = await controlerBaisses({ user: req.user, items: mappedItems, avant: facture.items, discountPin });
    if (controle.refus) return res.status(403).json(controle.refus);

    const total = mappedItems.reduce((s, i) => s + i.sousTotal, 0);
    const now = new Date();

    const update = {
      items: mappedItems,
      total,
      reste: total, // rien n'a encore été payé sur une facture 'partielle'
      updatedAt: now.toISOString(),
      lastEditedBy: req.user.username,
      lastEditedByNom: req.user.nom || req.user.username,
      lastEditedAt: now.toISOString(),
    };

    await docRef.update(update);

    if (facture.commandeId) {
      const cmdRef = db.collection('commandes').doc(facture.commandeId);
      const cmdDoc = await cmdRef.get();
      const modeUpdate = cmdDoc.exists
        ? { ...modeApresFacture(cmdDoc.data(), mappedItems), ...supplementApresFacture(cmdDoc.data(), mappedItems) }
        : {};
      if (Object.keys(modeUpdate).length > 0) {
        await cmdRef.update({ ...modeUpdate, updatedAt: now.toISOString() });
        eventBus.emit('commandes');
      }
    }

    invalidate();
    eventBus.emit('factures');

    pushNotification({
      type: 'info', icon: 'edit',
      titre: 'Facture modifiée',
      message: `${facture.numero} — nouveau total : ${formatMontant(total)}`,
      createdBy: req.user.username,
    });
    signalerBaisses(controle.baisses, facture, req.user);

    res.json({
      id: req.params.id, ...facture, ...update,
      ...(controle.validUntil ? { discountValidUntil: controle.validUntil } : {}),
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// DELETE /api/factures/:id — suppression définitive (admin uniquement).
// Ne touche pas à la commande liée : elle redevient facturable (voir canFacture
// côté client), contrairement à DELETE /api/commandes/:id qui, elle, supprime
// la facture liée en cascade.
router.delete('/:id', authenticateToken, requireRole('admin'), async (req, res) => {
  try {
    const docRef = db.collection('factures').doc(req.params.id);
    const doc = await docRef.get();
    if (!doc.exists) return res.status(404).json({ error: 'Facture introuvable' });

    const facture = doc.data();
    await docRef.delete();
    invalidate();
    eventBus.emit('factures');
    eventBus.emit('commandes');

    pushNotification({
      type: 'danger', icon: 'trash',
      titre: 'Facture supprimée',
      message: `${facture.numero} – supprimée par ${req.user.username}`,
      createdBy: req.user.username,
    });

    res.json({ message: 'Facture supprimée' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
