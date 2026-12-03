// Stock des fournitures (2026-12-03) : tout ce qui n'est ni un plat ni une boisson et qu'il
// faut racheter — mouchoirs, sachets d'Omo, savon liquide, éponges, sacs poubelle…
// Les articles sont une liste à part (collection fournitures_articles), avec pour chacun une
// unité (paquet, sachet, bidon…) et un SEUIL d'alerte : à ce niveau ou en dessous, il faut
// racheter.
//
// Tout est saisi à la main, comme le stock boissons :
//   ENTRÉE   : achat, réception (+ correction).
//   SORTIE   : ce qui a été sorti de la réserve dans la journée (+ perte, correction).
//   COMPTAGE : ce qui reste réellement. Il fixe le stock du jour ; l'écart avec le stock
//              attendu est gardé et compté comme une consommation (rien n'est inventé).
//   Stock = entrées − sorties, remis au compté à chaque comptage.
//
// Alerte « presque fini » : stock au seuil ou en dessous, OU moins de JOURS_ALERTE jours de
// stock au rythme de consommation des JOURS_RYTHME derniers jours.
// Logique pure, testée dans test/fournitures.test.js.

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const MOTIFS = {
  entree: ['achat', 'correction'],
  sortie: ['utilisation', 'perte', 'correction'],
  comptage: ['stock'],
};
const UNITES = ['pièce', 'paquet', 'sachet', 'bidon', 'flacon', 'rouleau', 'carton', 'boîte', 'litre', 'kg'];
const CATEGORIES = ['hygiene', 'entretien', 'cuisine', 'emballage', 'autre'];
// Liste de départ proposée quand rien n'est encore suivi (seuils modifiables ensuite).
const ARTICLES_COURANTS = [
  { nom: 'Mouchoirs (Kleenex)', unite: 'paquet', categorie: 'hygiene', seuil: 5 },
  { nom: 'Omo', unite: 'sachet', categorie: 'entretien', seuil: 3 },
  { nom: 'Savon liquide', unite: 'bidon', categorie: 'hygiene', seuil: 1 },
  { nom: 'Liquide vaisselle', unite: 'flacon', categorie: 'cuisine', seuil: 2 },
  { nom: 'Eau de Javel', unite: 'bidon', categorie: 'entretien', seuil: 1 },
  { nom: 'Papier toilette', unite: 'rouleau', categorie: 'hygiene', seuil: 6 },
  { nom: 'Serviettes en papier', unite: 'paquet', categorie: 'hygiene', seuil: 3 },
  { nom: 'Sacs poubelle', unite: 'rouleau', categorie: 'entretien', seuil: 2 },
  { nom: 'Éponges', unite: 'pièce', categorie: 'cuisine', seuil: 3 },
];
const JOURS_RYTHME = 14;
const JOURS_ALERTE = 3;
const MAX_JOURS_DETAIL = 62;

// Quantités à 2 décimales au plus (1,5 bidon) : arrondies pour éviter 0.30000000000000004.
const arrondi = (v) => Math.round(v * 100) / 100;
const quantite = (v, min) => {
  const q = Number(v);
  return Number.isFinite(q) && q >= min && q <= 100_000 && arrondi(q) === q ? q : null;
};
const vide = (v) => v === undefined || v === null || v === '';

const jourSuivant = (d) => {
  const x = new Date(`${d}T00:00:00Z`);
  x.setUTCDate(x.getUTCDate() + 1);
  return x.toISOString().slice(0, 10);
};
const ajouterJours = (d, n) => {
  const x = new Date(`${d}T00:00:00Z`);
  x.setUTCDate(x.getUTCDate() + n);
  return x.toISOString().slice(0, 10);
};
const nbJours = (debut, fin) => Math.round((Date.parse(`${fin}T00:00:00Z`) - Date.parse(`${debut}T00:00:00Z`)) / 86_400_000) + 1;

// body : { nom, unite, categorie, seuil }. Retourne { data } ou { error }.
function validerArticle(body) {
  const b = body || {};
  const nom = String(b.nom || '').trim().replace(/\s+/g, ' ').slice(0, 60);
  if (!nom) return { error: 'Nom de l\'article requis' };
  const unite = UNITES.includes(b.unite) ? b.unite : null;
  if (!unite) return { error: 'Unité invalide' };
  const categorie = CATEGORIES.includes(b.categorie) ? b.categorie : 'autre';
  const seuil = quantite(b.seuil, 0);
  if (seuil === null) return { error: 'Seuil d\'alerte invalide (0 ou plus)' };
  return { data: { nom, unite, categorie, seuil } };
}

// body : { date, sens, motif, note, lignes: [{ articleId, quantite }] }
//   sens 'comptage' : quantite = ce qui reste (0 accepté, case vide = non compté)
// articles : Map articleId → article. Retourne { data } ou { error }.
function validerMouvement(body, articles, today) {
  const b = body || {};
  if (!DATE_RE.test(b.date || '')) return { error: 'Date invalide (AAAA-MM-JJ)' };
  if (b.date > today) return { error: 'La date ne peut pas être dans le futur' };
  if (!MOTIFS[b.sens]) return { error: 'Type de saisie invalide' };
  const motif = b.motif || MOTIFS[b.sens][0];
  if (!MOTIFS[b.sens].includes(motif)) return { error: 'Motif invalide' };
  const note = String(b.note || '').trim().slice(0, 200);

  const lignes = [];
  const vus = new Set();
  for (const l of Array.isArray(b.lignes) ? b.lignes : []) {
    if (b.sens === 'comptage' ? vide(l.quantite) : !Number(l.quantite)) continue; // ligne laissée vide
    const q = quantite(l.quantite, b.sens === 'comptage' ? 0 : 0.01);
    if (q === null) return { error: 'Quantité invalide (nombre positif, 2 décimales au plus)' };
    const article = articles.get(l.articleId);
    if (!article) return { error: 'Article inconnu' };
    if (vus.has(l.articleId)) return { error: `${article.nom} saisi deux fois` };
    vus.add(l.articleId);
    lignes.push({ articleId: l.articleId, nom: article.nom, quantite: q });
  }
  if (!lignes.length) return { error: 'Indiquez au moins une quantité' };
  return { data: { date: b.date, sens: b.sens, motif, note, lignes } };
}

const actif = (m, fin) => !m.supprime && m.date <= fin && MOTIFS[m.sens]?.includes(m.motif);
// Dans une journée : entrées et sorties d'abord, le comptage en dernier.
const ordreDuJour = (m) => (m.sens === 'comptage' ? 1 : 0);

// Niveau d'un article : 'rupture' (plus rien), 'bas' (au seuil ou bientôt fini), 'ok'.
// `suivi` : l'article a déjà eu au moins une saisie (sinon on ne sait rien de son stock).
function niveau({ stock, seuil, joursRestants, suivi }) {
  if (!suivi) return 'inconnu';
  if (stock <= 0) return 'rupture';
  if (stock <= seuil) return 'bas';
  if (joursRestants !== null && joursRestants < JOURS_ALERTE) return 'bas';
  return 'ok';
}

// État du stock sur [debut, fin], avec le détail jour par jour si la période est courte.
// `mouvements` : TOUS les mouvements (le stock se calcule depuis le premier).
function calculerEtat({ articles, mouvements, debut, fin }) {
  const debutRythme = ajouterJours(fin, -(JOURS_RYTHME - 1));
  const avecDetail = nbJours(debut, fin) <= MAX_JOURS_DETAIL;
  const jours = [];
  if (avecDetail) for (let d = debut; d <= fin; d = jourSuivant(d)) jours.push(d);

  const lignes = new Map(articles.map(a => [a.id, {
    articleId: a.id, nom: a.nom, unite: a.unite, categorie: a.categorie || 'autre',
    seuil: Number(a.seuil) || 0, actif: a.actif !== false,
    stockDebut: 0, entrees: 0, sorties: 0, ecart: 0, stock: 0,
    dernierComptage: null, premiereSaisie: null, consoRythme: 0,
    parJour: avecDetail ? Object.fromEntries(jours.map(d => [d, { conso: 0, entree: 0, stock: null }])) : null,
  }]));

  const actifs = (mouvements || []).filter(m => actif(m, fin)).sort((a, b) =>
    a.date.localeCompare(b.date) || ordreDuJour(a) - ordreDuJour(b)
    || String(a.createdAt || '').localeCompare(String(b.createdAt || '')));

  // Stock en fin de chaque jour : on avance jour par jour en appliquant les mouvements.
  let i = 0;
  const appliquer = (m) => {
    const dansPeriode = m.date >= debut;
    const dansRythme = m.date >= debutRythme;
    for (const l of m.lignes || []) {
      const r = lignes.get(l.articleId);
      if (!r) continue; // article supprimé depuis
      if (!r.premiereSaisie) r.premiereSaisie = m.date;
      const jour = r.parJour?.[m.date];
      let conso = 0;
      if (m.sens === 'entree') {
        r.stock = arrondi(r.stock + l.quantite);
        if (dansPeriode) r.entrees = arrondi(r.entrees + l.quantite);
        if (jour) jour.entree = arrondi(jour.entree + l.quantite);
      } else if (m.sens === 'sortie') {
        r.stock = arrondi(r.stock - l.quantite);
        conso = l.quantite;
        if (dansPeriode) r.sorties = arrondi(r.sorties + l.quantite);
      } else {
        const ecart = arrondi(r.stock - l.quantite); // > 0 : utilisé sans être noté
        conso = Math.max(0, ecart);
        if (dansPeriode) r.ecart = arrondi(r.ecart + ecart);
        r.stock = l.quantite;
        r.dernierComptage = m.date;
      }
      if (conso) {
        if (dansRythme) r.consoRythme = arrondi(r.consoRythme + conso);
        if (jour) jour.conso = arrondi(jour.conso + conso);
      }
    }
  };
  while (i < actifs.length && actifs[i].date < debut) appliquer(actifs[i++]);
  for (const r of lignes.values()) r.stockDebut = r.stock;
  if (avecDetail) {
    for (const d of jours) {
      while (i < actifs.length && actifs[i].date === d) appliquer(actifs[i++]);
      for (const r of lignes.values()) r.parJour[d].stock = r.premiereSaisie ? r.stock : null;
    }
  }
  while (i < actifs.length) appliquer(actifs[i++]);

  const resultat = [...lignes.values()].map(r => {
    // Rythme : sur les JOURS_RYTHME derniers jours, ou depuis la première saisie si plus récente.
    const depuis = r.premiereSaisie && r.premiereSaisie > debutRythme ? r.premiereSaisie : debutRythme;
    const joursObserves = r.premiereSaisie ? Math.max(1, nbJours(depuis, fin)) : 0;
    const parJourMoyen = joursObserves ? arrondi(r.consoRythme / joursObserves) : 0;
    const joursRestants = parJourMoyen > 0 ? Math.floor(Math.max(0, r.stock) / parJourMoyen) : null;
    const suivi = Boolean(r.premiereSaisie);
    const { consoRythme, stock, ...reste } = r;
    return {
      ...reste,
      stockFin: stock,
      consommeParJour: parJourMoyen,
      joursRestants,
      niveau: niveau({ stock, seuil: r.seuil, joursRestants, suivi }),
    };
  }).sort((a, b) => a.nom.localeCompare(b.nom, 'fr'));

  const actifsSeuls = resultat.filter(r => r.actif);
  return {
    debut, fin, jours,
    rythme: { jours: JOURS_RYTHME, alerteJours: JOURS_ALERTE },
    lignes: resultat,
    alertes: actifsSeuls.filter(r => r.niveau === 'rupture' || r.niveau === 'bas'),
    totaux: {
      articles: actifsSeuls.length,
      rupture: actifsSeuls.filter(r => r.niveau === 'rupture').length,
      bas: actifsSeuls.filter(r => r.niveau === 'bas').length,
      nonSuivis: actifsSeuls.filter(r => r.niveau === 'inconnu').length,
    },
  };
}

// Articles qui viennent de passer en alerte entre deux états (avant / après une saisie) :
// on ne prévient qu'une fois, au moment où ça bascule, pas à chaque saisie.
const GRAVITE = { inconnu: 0, ok: 0, bas: 1, rupture: 2 };
function nouvellesAlertes(avant, apres) {
  const precedent = new Map((avant?.lignes || []).map(l => [l.articleId, l.niveau]));
  return (apres?.alertes || []).filter(l => GRAVITE[l.niveau] > GRAVITE[precedent.get(l.articleId) || 'inconnu']);
}

module.exports = {
  MOTIFS, UNITES, CATEGORIES, ARTICLES_COURANTS, JOURS_RYTHME, JOURS_ALERTE, MAX_JOURS_DETAIL,
  validerArticle, validerMouvement, calculerEtat, nouvellesAlertes,
};
