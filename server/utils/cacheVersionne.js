// Cache juste sur TOUS les serveurs (problème constaté le 2026-12-14 sur le stock boissons).
// L'app passe d'un serveur à l'autre : Render, le secours AWS, et plusieurs copies Lambda en
// même temps. Chacun garde ses listes en mémoire. Vider le cache après une saisie ne vidait que
// celui du serveur qui l'avait reçue : les autres montraient encore l'ancien stock pendant
// 5 minutes, et une saisie supprimée réapparaissait (2e suppression → « introuvable »).
//
// Chaque écriture augmente un numéro de version dans _meta/version-<nom>. Chaque lecture relit
// ce numéro (1 lecture Firestore) et ne recharge la collection que s'il a changé.
const { db, FieldValue } = require('../firebase-admin');
const cache = require('./cache');

const GARDE_MS = 30 * 60_000;
const ref = (nom) => db.collection('_meta').doc(`version-${nom}`);

// Le numéro est lu AVANT la collection : une écriture faite pendant le chargement laisse des
// données rangées sous l'ancien numéro, la lecture suivante voit le nouveau et recharge.
async function lireVersionne(nom, loader) {
  const snap = await ref(nom).get();
  const v = (snap.exists && snap.data().v) || 0;
  return cache.remember(`${nom}@${v}`, GARDE_MS, loader);
}

// À appeler après chaque écriture réussie, avant de répondre à l'app.
async function marquerModifie(...noms) {
  const le = new Date().toISOString();
  await Promise.all(noms.map(nom => ref(nom).set({ v: FieldValue.increment(1), le }, { merge: true })));
}

module.exports = { lireVersionne, marquerModifie };
