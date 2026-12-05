// Versements en banque (2026-12-05) : l'argent des recettes déposé à la banque.
// Chaque versement a sa date de dépôt, le numéro du bordereau (référence donnée par la
// banque), le montant et, si on le précise, les jours de recettes qu'il couvre (ex. versement
// du lundi = recettes du vendredi au dimanche). Le rapport de rentabilité rapproche alors le
// versement des recettes de ces jours-là.
// Toute la recette en espèces est versée : les dépenses sont payées à part (retraits en
// banque ou argent du patron), elles ne sont pas déduites de ce qui doit être versé.
// Comme les dépenses : jamais effacé (suppression douce) et chaque changement est historisé.
// Logique pure, testée dans test/rentabilite.test.js.

const { estEncaissee } = require('./bilan');

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const REFERENCE_MAX = 40;
const BANQUE_MAX = 60;
const NOTE_MAX = 300;
const MONTANT_MAX = 500_000_000;
const CHAMPS_MODIFIABLES = ['date', 'reference', 'montant', 'banque', 'periodeDebut', 'periodeFin', 'note'];

// body : { date, reference, montant, banque?, periodeDebut?, periodeFin?, note? }
function validerVersement(body, { partiel = false, today } = {}) {
  const b = body || {};
  const data = {};
  const has = (k) => b[k] !== undefined;

  if (!partiel || has('date')) {
    if (!DATE_RE.test(b.date || '')) return { error: 'Date du versement invalide (AAAA-MM-JJ)' };
    if (today && b.date > today) return { error: 'La date ne peut pas être dans le futur' };
    data.date = b.date;
  }
  if (!partiel || has('reference')) {
    const reference = String(b.reference || '').trim().replace(/\s+/g, ' ');
    if (!reference) return { error: 'Le numéro du bordereau (référence du versement) est requis' };
    if (reference.length > REFERENCE_MAX) return { error: `Référence trop longue (${REFERENCE_MAX} caractères max)` };
    data.reference = reference;
  }
  if (!partiel || has('montant')) {
    const montant = Number(b.montant);
    if (!Number.isFinite(montant) || montant <= 0) return { error: 'Le montant doit être un nombre positif' };
    if (montant > MONTANT_MAX) return { error: 'Montant anormalement élevé, vérifiez la saisie' };
    data.montant = Math.round(montant);
  }
  if (!partiel || has('banque')) {
    data.banque = String(b.banque || '').trim().replace(/\s+/g, ' ').slice(0, BANQUE_MAX);
  }
  if (!partiel || has('note')) {
    const note = String(b.note || '').trim();
    if (note.length > NOTE_MAX) return { error: `Note trop longue (${NOTE_MAX} caractères max)` };
    data.note = note;
  }
  if (!partiel || has('periodeDebut') || has('periodeFin')) {
    const debut = b.periodeDebut || null;
    const fin = b.periodeFin || debut;
    if (debut || fin) {
      if (!DATE_RE.test(debut || '') || !DATE_RE.test(fin || '')) return { error: 'Jours de recettes couverts invalides' };
      if (debut > fin) return { error: 'Jours couverts : la date de début doit précéder la date de fin' };
      const depot = data.date || b.date;
      if (depot && fin > depot) return { error: 'Un versement ne peut pas couvrir des recettes postérieures à sa date' };
    }
    data.periodeDebut = debut;
    data.periodeFin = debut ? fin : null;
  }
  if (partiel && Object.keys(data).length === 0) return { error: 'Aucune modification fournie' };
  return { data };
}

// Ce qui doit être versé pour des jours de recettes : les factures payées en espèces de ces
// jours. Les autres paiements (mobile money, carte, virement) ne passent pas par la caisse.
function especesAVerser(factures, debut, fin) {
  let especes = 0;
  let autres = 0;
  for (const f of factures || []) {
    if (!estEncaissee(f) || f.date < debut || f.date > fin) continue;
    if ((f.modePaiement || 'especes') === 'especes') especes += f.total || 0;
    else autres += f.total || 0;
  }
  return { especes, autres };
}

function entreeHistorique(action, user, now, avant = {}, apres = {}) {
  const modifies = {};
  for (const k of CHAMPS_MODIFIABLES) {
    if (k in apres && (apres[k] ?? null) !== (avant[k] ?? null)) modifies[k] = { avant: avant[k] ?? null, apres: apres[k] };
  }
  return {
    action, par: user.username, parNom: user.nom || user.username, at: now.toISOString(),
    ...(action === 'modification' ? { modifies } : {}),
  };
}

module.exports = { validerVersement, especesAVerser, entreeHistorique, CHAMPS_MODIFIABLES };
