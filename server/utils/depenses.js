// Dépenses quotidiennes du restaurant (admin uniquement, voir routes/depenses.js).
// Logique pure : validation et historique, testables sans Firestore.

// Clés stables en base, libellés traduits côté client (i18n.js, "depenses.cat_*").
// "achat-boissons" est séparé de "marche-vivres" (demande du 2026-11-01) pour que le
// bilan montre ce que coûtent les boissons à part.
// "emballages", "hygiene-entretien" et "loyer" (2026-12-05) : les petites dépenses (bols, sachets,
// film, Kleenex, Omo…) étaient noyées dans "autre" — séparées pour connaître les frais généraux.
const CATEGORIES_DEPENSES = [
  'marche-vivres', 'achat-boissons', 'emballages', 'hygiene-entretien', 'gaz', 'transport',
  'electricite-eau', 'loyer', 'salaires', 'entretien-materiel', 'autre',
];
// Regroupement pour la rentabilité : coût de la nourriture, coût des boissons, personnel ;
// tout le reste forme les frais généraux.
const GROUPE_DEPENSE = { 'marche-vivres': 'nourriture', 'achat-boissons': 'boissons', salaires: 'personnel' };
const groupeDepense = (categorie) => GROUPE_DEPENSE[categorie] || 'frais-generaux';
const MODES_PAIEMENT_DEPENSE = ['especes', 'mobile', 'carte', 'virement'];
const CHAMPS_MODIFIABLES = ['date', 'libelle', 'categorie', 'montant', 'modePaiement', 'note', 'fournisseur', 'lignes'];

// Détail d'un achat (facultatif) : ce qui a été acheté, combien, à quel prix — c'est ce qui
// permet ensuite de voir quels produits coûtent le plus et où négocier. Quand il y a un
// détail, le montant de la dépense est la somme des lignes (jamais saisi deux fois).
const LIGNES_MAX = 60;
const ARTICLE_MAX = 60;
const UNITE_MAX = 15;
const FOURNISSEUR_MAX = 60;

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const LIBELLE_MAX = 120;
const NOTE_MAX = 500;
// Garde-fou contre une faute de frappe (un zéro de trop) plutôt qu'une vraie limite métier.
const MONTANT_MAX = 100_000_000;

// Valide un corps de requête. `partiel` (modification) n'exige que les champs présents.
// Retourne { error } ou { data } avec uniquement des champs connus et normalisés.
function validateDepense(body, { partiel = false, today } = {}) {
  const data = {};
  const has = (k) => body[k] !== undefined;

  if (!partiel || has('date')) {
    if (!DATE_RE.test(body.date || '')) return { error: 'Date invalide (format attendu AAAA-MM-JJ)' };
    if (today && body.date > today) return { error: 'La date ne peut pas être dans le futur' };
    data.date = body.date;
  }
  if (!partiel || has('libelle')) {
    const libelle = String(body.libelle || '').trim();
    if (!libelle) return { error: 'Le libellé est requis' };
    if (libelle.length > LIBELLE_MAX) return { error: `Libellé trop long (${LIBELLE_MAX} caractères max)` };
    data.libelle = libelle;
  }
  if (!partiel || has('categorie')) {
    if (!CATEGORIES_DEPENSES.includes(body.categorie)) return { error: 'Catégorie invalide' };
    data.categorie = body.categorie;
  }
  // Avec un détail d'achats, le montant est la somme des lignes (calculée plus bas).
  const avecLignes = Array.isArray(body.lignes) && body.lignes.some(l => String(l?.article || '').trim());
  if ((!partiel || has('montant')) && !avecLignes) {
    const montant = Number(body.montant);
    if (!Number.isFinite(montant) || montant <= 0) return { error: 'Le montant doit être un nombre positif' };
    if (montant > MONTANT_MAX) return { error: 'Montant anormalement élevé, vérifiez la saisie' };
    data.montant = Math.round(montant);
  }
  if (!partiel || has('modePaiement')) {
    if (!MODES_PAIEMENT_DEPENSE.includes(body.modePaiement)) return { error: 'Mode de paiement invalide' };
    data.modePaiement = body.modePaiement;
  }
  if (!partiel || has('note')) {
    const note = String(body.note || '').trim();
    if (note.length > NOTE_MAX) return { error: `Note trop longue (${NOTE_MAX} caractères max)` };
    data.note = note;
  }
  if (has('fournisseur')) {
    data.fournisseur = String(body.fournisseur || '').trim().replace(/\s+/g, ' ').slice(0, FOURNISSEUR_MAX);
  }
  if (has('lignes')) {
    const { lignes, error } = validerLignes(body.lignes);
    if (error) return { error };
    data.lignes = lignes;
    if (lignes.length) data.montant = lignes.reduce((s, l) => s + l.montant, 0);
    if (lignes.length && data.montant > MONTANT_MAX) return { error: 'Montant anormalement élevé, vérifiez la saisie' };
  }
  if (partiel && Object.keys(data).length === 0) return { error: 'Aucune modification fournie' };
  return { data };
}

const nombre = (v) => (v === '' || v === null || v === undefined ? NaN : Number(String(v).replace(',', '.')));

// Lignes d'achat : [{ article, quantite, unite, prixUnitaire }] → normalisées, montant calculé.
// Une ligne sans article ni prix est ignorée (ligne laissée vide dans le formulaire).
function validerLignes(brut) {
  if (brut === null) return { lignes: [] };
  if (!Array.isArray(brut)) return { error: 'Détail des achats invalide' };
  const lignes = [];
  for (const l of brut) {
    const article = String(l?.article || '').trim().replace(/\s+/g, ' ');
    const absent = (v) => v === '' || v === undefined || v === null;
    // 2026-12-06 : saisie simple « produit + montant » (quantités et prix unitaires rarement
    // connus au marché). L'ancien format (quantité × prix unitaire) reste accepté.
    const simple = absent(l?.prixUnitaire) && absent(l?.quantite) && !absent(l?.montant);
    const vide = !article && absent(l?.prixUnitaire) && absent(l?.montant);
    if (vide) continue;
    if (!article) return { error: 'Chaque ligne d\'achat doit avoir un article' };
    if (article.length > ARTICLE_MAX) return { error: `Nom d'article trop long (${ARTICLE_MAX} caractères max)` };
    if (simple) {
      const montant = nombre(l.montant);
      if (!Number.isFinite(montant) || montant < 0 || montant > MONTANT_MAX) return { error: `Montant invalide pour « ${article} »` };
      lignes.push({ article, montant: Math.round(montant) });
      continue;
    }
    const quantite = nombre(l.quantite ?? 1);
    if (!Number.isFinite(quantite) || quantite <= 0 || quantite > 100_000) return { error: `Quantité invalide pour « ${article} »` };
    const prixUnitaire = nombre(l.prixUnitaire);
    if (!Number.isFinite(prixUnitaire) || prixUnitaire < 0 || prixUnitaire > MONTANT_MAX) return { error: `Prix invalide pour « ${article} »` };
    const unite = String(l.unite || '').trim().slice(0, UNITE_MAX) || 'pièce';
    lignes.push({
      article, unite,
      quantite: Math.round(quantite * 100) / 100,
      prixUnitaire: Math.round(prixUnitaire),
      montant: Math.round(quantite * prixUnitaire),
    });
  }
  if (lignes.length > LIGNES_MAX) return { error: `Trop de lignes (${LIGNES_MAX} max) : faites deux dépenses` };
  if (lignes.length && lignes.every(l => l.montant === 0)) return { error: 'Le montant doit être un nombre positif' };
  return { lignes };
}

const memeValeur = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

// Entrée d'historique : qui, quand, quoi, et les valeurs AVANT changement (seulement les
// champs réellement modifiés) — permet de retrouver un montant corrigé ou supprimé.
function entreeHistorique(action, user, now, avant = {}, apres = {}) {
  const modifies = {};
  for (const k of CHAMPS_MODIFIABLES) {
    if (k in apres && !memeValeur(apres[k], avant[k])) modifies[k] = { avant: avant[k] ?? null, apres: apres[k] };
  }
  return {
    action,
    par: user.username,
    parNom: user.nom || user.username,
    at: now.toISOString(),
    ...(action === 'modification' ? { modifies } : {}),
  };
}

module.exports = {
  CATEGORIES_DEPENSES, MODES_PAIEMENT_DEPENSE, CHAMPS_MODIFIABLES, groupeDepense,
  validateDepense, validerLignes, entreeHistorique,
};
