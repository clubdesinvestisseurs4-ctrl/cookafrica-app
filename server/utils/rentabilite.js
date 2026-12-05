// Rentabilité (2026-12-05) : où va l'argent, ce que rapporte la nourriture, ce que rapporte
// chaque type de boisson, ce que coûtent les frais généraux — et où on peut économiser.
//
// Règles (mêmes bases que le bilan, utils/bilan.js) :
//   - Recettes = factures PAYÉES, à la date de la commande. Une ligne « Boissons » est une
//     recette boissons (rangée par type : eau, jus, sucreries…), une ligne « Remise » une
//     remise, tout le reste est de la nourriture.
//   - Nourriture : recettes plats − marché vivrier (dépenses « marche-vivres » de la période).
//   - Boissons : recettes − coût d'achat des bouteilles VENDUES (quantité × prix d'achat). Le
//     prix d'achat est celui du menu (champ prixAchat) ou, à défaut, le dernier prix saisi à
//     une entrée du stock boissons. Les achats de boissons payés sur la période (dépenses
//     « achat-boissons ») sont montrés à part : c'est de la trésorerie, pas le coût des ventes.
//   - Compte de résultat (= bilan) : recettes − marché − achats boissons − frais généraux −
//     salaires.
//   - Achats détaillés : les lignes des dépenses (article, quantité, unité, prix) regroupées par
//     article et unité, pour voir ce qui coûte le plus et les écarts de prix (à négocier).
//   - Versements : rapprochés des recettes en espèces des jours qu'ils couvrent, moins les
//     dépenses payées en espèces ces jours-là (l'argent sorti de la caisse pour le marché).
// Logique pure, testée dans test/rentabilite.test.js.

const { estEncaissee, estVente } = require('./bilan');
const { TYPES_BOISSON, typeDeMenu, deviner } = require('./typesBoisson');
const { CATEGORIES_DEPENSES, groupeDepense } = require('./depenses');

const GROUPES = ['nourriture', 'boissons', 'frais-generaux', 'personnel'];
const MAX_JOURS = 400;
// Repères courants en restauration, pour situer les ratios (pas des objectifs imposés).
const REPERES = { coutNourriturePct: [30, 40], fraisGenerauxPct: 15, margeBoissonPct: 30, ecartPrixPct: 15 };

const sansAccents = (s) => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
const cleArticle = (nom) => sansAccents(nom).replace(/[^a-z0-9]+/g, ' ').trim();
const pct = (part, total) => (total ? Math.round((part * 1000) / total) / 10 : null);
const dansPeriode = (date, debut, fin) => date >= debut && date <= fin;

function joursEntre(debut, fin) {
  const jours = [];
  for (let d = new Date(`${debut}T00:00:00Z`); d <= new Date(`${fin}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + 1)) {
    jours.push(d.toISOString().slice(0, 10));
  }
  return jours;
}

const prixValide = (v) => v !== null && v !== undefined && v !== '' && Number.isFinite(Number(v)) && Number(v) >= 0;

// Prix d'achat unitaire de chaque boisson : celui du menu, sinon le dernier saisi au stock
// (entrée datée au plus tard `fin`). Map menuItemId → { prix, source }.
function prixAchatBoissons(menu, mouvements, fin) {
  const dernierStock = new Map();
  const entrees = (mouvements || [])
    .filter(m => !m.supprime && m.sens === 'entree' && (!fin || m.date <= fin))
    .sort((a, b) => a.date.localeCompare(b.date) || String(a.createdAt || '').localeCompare(String(b.createdAt || '')));
  for (const m of entrees) {
    for (const l of m.lignes || []) if (prixValide(l.prixAchat)) dernierStock.set(l.menuItemId, Number(l.prixAchat));
  }
  const prix = new Map();
  for (const m of menu || []) {
    if (m.categorie !== 'Boissons') continue;
    if (prixValide(m.prixAchat)) prix.set(m.id, { prix: Number(m.prixAchat), source: 'menu' });
    else if (dernierStock.has(m.id)) prix.set(m.id, { prix: dernierStock.get(m.id), source: 'stock' });
  }
  return prix;
}

// Lignes d'achat des dépenses regroupées par article (+ unité) : ce qui coûte le plus, prix
// payés (min / max / moyen / dernier), fournisseurs, et ce qu'on aurait économisé en payant
// toujours le meilleur prix observé.
function analyserAchats(depenses) {
  const groupes = new Map();
  let totalDetaille = 0;
  const nonDetaille = {};
  for (const d of depenses) {
    const lignes = Array.isArray(d.lignes) ? d.lignes : [];
    if (!lignes.length) {
      nonDetaille[d.categorie] = (nonDetaille[d.categorie] || 0) + (d.montant || 0);
      continue;
    }
    for (const l of lignes) {
      const unite = String(l.unite || 'pièce').toLowerCase();
      const cle = `${cleArticle(l.article)}|${cleArticle(unite)}`;
      if (!groupes.has(cle)) {
        groupes.set(cle, { article: l.article, unite, achats: [], fournisseurs: new Set(), categories: new Set() });
      }
      const g = groupes.get(cle);
      g.achats.push({ date: d.date, quantite: Number(l.quantite) || 0, prixUnitaire: Number(l.prixUnitaire) || 0, montant: Number(l.montant) || 0, fournisseur: d.fournisseur || '' });
      if (d.fournisseur) g.fournisseurs.add(d.fournisseur);
      g.categories.add(d.categorie);
      totalDetaille += Number(l.montant) || 0;
    }
  }

  const articles = [...groupes.values()].map(g => {
    const achats = g.achats.sort((a, b) => a.date.localeCompare(b.date));
    const quantite = Math.round(achats.reduce((s, a) => s + a.quantite, 0) * 100) / 100;
    const montant = achats.reduce((s, a) => s + a.montant, 0);
    const prixPayes = achats.filter(a => a.quantite > 0).map(a => a.prixUnitaire);
    const prixMin = prixPayes.length ? Math.min(...prixPayes) : 0;
    const prixMax = prixPayes.length ? Math.max(...prixPayes) : 0;
    const dernier = achats[achats.length - 1];
    // Fournisseur au meilleur prix (s'il est connu) : utile pour savoir à qui s'adresser.
    const meilleur = achats.filter(a => a.prixUnitaire === prixMin && a.fournisseur).pop();
    return {
      article: g.article,
      unite: g.unite,
      nbAchats: achats.length,
      quantite,
      montant,
      prixMin, prixMax,
      prixMoyen: quantite ? Math.round(montant / quantite) : 0,
      dernierPrix: dernier?.prixUnitaire ?? 0,
      dernierDate: dernier?.date ?? null,
      ecartPct: prixMin ? Math.round(((prixMax - prixMin) * 100) / prixMin) : 0,
      economiePossible: Math.round(achats.reduce((s, a) => s + (a.prixUnitaire - prixMin) * a.quantite, 0)),
      meilleurFournisseur: meilleur?.fournisseur || null,
      fournisseurs: [...g.fournisseurs],
      categories: [...g.categories],
    };
  }).sort((a, b) => b.montant - a.montant || a.article.localeCompare(b.article, 'fr'));

  return { articles, totalDetaille, nonDetaille };
}

function computeRentabilite({ factures, menu, depenses, mouvementsBoissons, versements, etatStock, debut, fin }) {
  const menuById = new Map((menu || []).map(m => [m.id, m]));
  const prixAchat = prixAchatBoissons(menu, mouvementsBoissons, fin);
  const encaissees = (factures || []).filter(estEncaissee);
  const ventes = encaissees.filter(f => dansPeriode(f.date, debut, fin));
  const depensesActives = (depenses || []).filter(d => !d.supprimee);
  const depensesPeriode = depensesActives.filter(d => dansPeriode(d.date, debut, fin));
  const versementsActifs = (versements || []).filter(v => !v.supprime);
  const versementsPeriode = versementsActifs.filter(v => dansPeriode(v.date, debut, fin))
    .sort((a, b) => a.date.localeCompare(b.date) || String(a.createdAt || '').localeCompare(String(b.createdAt || '')));

  // ── Jours de la période (chacun affiché, même vide) ──
  const parJour = new Map();
  const jour = (date) => {
    if (!parJour.has(date)) {
      parJour.set(date, { date, nourriture: 0, boissons: 0, parType: {}, remises: 0, total: 0, especes: 0, depenses: 0, depensesMarche: 0, verse: 0, versements: [] });
    }
    return parJour.get(date);
  };
  const jours = joursEntre(debut, fin);
  if (jours.length <= MAX_JOURS) jours.forEach(jour);

  // ── Recettes ──
  const recettes = { total: 0, nourriture: 0, boissons: 0, remises: 0, nbVentes: ventes.length, parModePaiement: {} };
  const nourritureParCategorie = new Map();
  const platsVendus = new Map();
  const types = new Map(TYPES_BOISSON.map(t => [t, { type: t, quantite: 0, ca: 0, cout: 0, caSansCout: 0, quantiteSansCout: 0, articles: new Map() }]));

  for (const f of ventes) {
    const j = jour(f.date);
    const total = f.total || 0;
    recettes.total += total;
    j.total += total;
    const mode = f.modePaiement || 'especes';
    recettes.parModePaiement[mode] = (recettes.parModePaiement[mode] || 0) + total;
    if (mode === 'especes') j.especes += total;

    for (const item of f.items || []) {
      const montant = Number(item.sousTotal) || 0;
      const qte = Number(item.quantite) || 0;
      if (item.categorie === 'Boissons') {
        const m = item.menuItemId ? menuById.get(item.menuItemId) : null;
        const type = m ? typeDeMenu(m) : deviner(item.nom);
        const t = types.get(type);
        const pa = m ? prixAchat.get(m.id) : null;
        t.quantite += qte;
        t.ca += montant;
        const nom = m?.nom || item.nom;
        if (!t.articles.has(nom)) {
          t.articles.set(nom, { menuItemId: m?.id || null, nom, quantite: 0, ca: 0, cout: 0, prixVente: m ? Number(m.prix) || 0 : null, prixAchat: pa ? pa.prix : null, sourcePrixAchat: pa?.source || null });
        }
        const a = t.articles.get(nom);
        a.quantite += qte;
        a.ca += montant;
        if (pa) { t.cout += qte * pa.prix; a.cout += qte * pa.prix; } else { t.caSansCout += montant; t.quantiteSansCout += qte; }
        recettes.boissons += montant;
        j.boissons += montant;
        j.parType[type] = (j.parType[type] || 0) + montant;
      } else if (item.categorie === 'Remise' || montant < 0) {
        recettes.remises += montant;
        j.remises += montant;
      } else {
        const cat = item.categorie || 'Autre';
        if (!nourritureParCategorie.has(cat)) nourritureParCategorie.set(cat, { categorie: cat, quantite: 0, ca: 0 });
        const c = nourritureParCategorie.get(cat);
        c.quantite += qte;
        c.ca += montant;
        const nom = item.nom || '?';
        if (!platsVendus.has(nom)) platsVendus.set(nom, { nom, categorie: cat, quantite: 0, ca: 0 });
        platsVendus.get(nom).quantite += qte;
        platsVendus.get(nom).ca += montant;
        recettes.nourriture += montant;
        j.nourriture += montant;
      }
    }
  }
  recettes.nonEncaisse = (factures || [])
    .filter(f => estVente(f) && f.statut !== 'payee' && dansPeriode(f.date, debut, fin))
    .reduce((s, f) => s + (f.reste ?? f.total ?? 0), 0);
  recettes.nourritureParCategorie = [...nourritureParCategorie.values()].sort((a, b) => b.ca - a.ca);
  recettes.platsVendus = [...platsVendus.values()].sort((a, b) => b.ca - a.ca);

  // ── Dépenses ──
  const parCategorie = new Map(CATEGORIES_DEPENSES.map(c => [c, { categorie: c, groupe: groupeDepense(c), montant: 0, nb: 0 }]));
  const parGroupe = Object.fromEntries(GROUPES.map(g => [g, 0]));
  let totalDepenses = 0;
  for (const d of depensesPeriode) {
    if (!parCategorie.has(d.categorie)) parCategorie.set(d.categorie, { categorie: d.categorie, groupe: groupeDepense(d.categorie), montant: 0, nb: 0 });
    const c = parCategorie.get(d.categorie);
    c.montant += d.montant || 0;
    c.nb += 1;
    parGroupe[c.groupe] += d.montant || 0;
    totalDepenses += d.montant || 0;
    const j = jour(d.date);
    j.depenses += d.montant || 0;
    if (d.categorie === 'marche-vivres') j.depensesMarche += d.montant || 0;
  }
  const depensesResume = {
    total: totalDepenses,
    nb: depensesPeriode.length,
    parGroupe,
    parCategorie: [...parCategorie.values()].filter(c => c.nb).map(c => ({
      ...c, pctRecettes: pct(c.montant, recettes.total), pctDepenses: pct(c.montant, totalDepenses),
    })).sort((a, b) => b.montant - a.montant),
  };

  // ── Nourriture ──
  const coutMarche = parGroupe.nourriture;
  const nourriture = {
    ca: recettes.nourriture,
    coutMarche,
    marge: recettes.nourriture - coutMarche,
    coutPct: pct(coutMarche, recettes.nourriture),
    joursVenteSansMarche: [...parJour.values()].filter(j => j.nourriture > 0 && !j.depensesMarche).length,
    joursAvecVente: [...parJour.values()].filter(j => j.nourriture > 0).length,
  };

  // ── Boissons par type ──
  const typesListe = [...types.values()].map(t => {
    const caCouvert = t.ca - t.caSansCout;
    return {
      type: t.type, quantite: t.quantite, ca: t.ca, cout: Math.round(t.cout),
      marge: Math.round(caCouvert - t.cout),
      margePct: pct(caCouvert - t.cout, caCouvert),
      caSansCout: t.caSansCout, quantiteSansCout: t.quantiteSansCout,
      partCa: pct(t.ca, recettes.boissons),
      articles: [...t.articles.values()].map(a => ({
        ...a, cout: Math.round(a.cout),
        marge: a.prixAchat === null ? null : Math.round(a.ca - a.cout),
        margePct: a.prixAchat === null ? null : pct(a.ca - a.cout, a.ca),
      })).sort((x, y) => y.ca - x.ca || x.nom.localeCompare(y.nom, 'fr')),
    };
  });
  const somme = (k) => typesListe.reduce((s, t) => s + (t[k] || 0), 0);
  const caCouvertBoissons = somme('ca') - somme('caSansCout');
  // Toutes les boissons du menu vendues à perte ou sans marge (prix d'achat ≥ prix de vente).
  const aPerte = (menu || []).filter(m => m.categorie === 'Boissons' && prixAchat.has(m.id) && Number(m.prix) > 0 && prixAchat.get(m.id).prix >= Number(m.prix))
    .map(m => ({ menuItemId: m.id, nom: m.nom, prixVente: Number(m.prix), prixAchat: prixAchat.get(m.id).prix }));
  const sansPrixAchat = typesListe.flatMap(t => t.articles.filter(a => a.prixAchat === null).map(a => ({ ...a, type: t.type })))
    .sort((a, b) => b.ca - a.ca);
  const boissons = {
    ca: recettes.boissons,
    cout: somme('cout'),
    marge: Math.round(caCouvertBoissons - somme('cout')),
    margePct: pct(caCouvertBoissons - somme('cout'), caCouvertBoissons),
    caSansCout: somme('caSansCout'),
    achatsPayes: parGroupe.boissons,
    types: typesListe.filter(t => t.quantite || t.ca),
    sansPrixAchat,
    aPerte,
    menuSansPrixAchat: (menu || []).filter(m => m.categorie === 'Boissons' && !prixAchat.has(m.id)).length,
  };

  // ── Compte de résultat (même résultat que le bilan) ──
  const compte = {
    recettes: recettes.total,
    marcheVivrier: parGroupe.nourriture,
    achatsBoissons: parGroupe.boissons,
    margeBrute: recettes.total - parGroupe.nourriture - parGroupe.boissons,
    fraisGeneraux: parGroupe['frais-generaux'],
    personnel: parGroupe.personnel,
    resultat: recettes.total - totalDepenses,
  };
  compte.margeBrutePct = pct(compte.margeBrute, compte.recettes);
  compte.resultatPct = pct(compte.resultat, compte.recettes);
  compte.fraisGenerauxPct = pct(compte.fraisGeneraux, compte.recettes);

  // ── Achats détaillés ──
  const achats = analyserAchats(depensesPeriode);

  // ── Versements ──
  // Espèces encaissées et dépenses payées en espèces d'un intervalle de jours (toutes dates
  // fournies, pas seulement la période du rapport : un versement peut couvrir des jours d'avant).
  const especesEntre = (a, b) => encaissees.filter(f => dansPeriode(f.date, a, b) && (f.modePaiement || 'especes') === 'especes')
    .reduce((s, f) => s + (f.total || 0), 0);
  const recettesEntre = (a, b) => encaissees.filter(f => dansPeriode(f.date, a, b)).reduce((s, f) => s + (f.total || 0), 0);
  const depEspecesEntre = (a, b) => depensesActives.filter(d => dansPeriode(d.date, a, b) && d.modePaiement === 'especes')
    .reduce((s, d) => s + (d.montant || 0), 0);
  const listeVersements = versementsPeriode.map(v => {
    const j = jour(v.date);
    j.verse += v.montant || 0;
    j.versements.push({ reference: v.reference, montant: v.montant || 0 });
    const base = {
      id: v.id, date: v.date, reference: v.reference, montant: v.montant || 0, banque: v.banque || '',
      periodeDebut: v.periodeDebut || null, periodeFin: v.periodeFin || null, note: v.note || '',
      createdByNom: v.createdByNom || v.createdBy || '',
    };
    if (!v.periodeDebut) return base;
    const especes = especesEntre(v.periodeDebut, v.periodeFin);
    const depEspeces = depEspecesEntre(v.periodeDebut, v.periodeFin);
    const attendu = especes - depEspeces;
    return { ...base, recettesCouvertes: recettesEntre(v.periodeDebut, v.periodeFin), especesCouvertes: especes, depensesEspecesCouvertes: depEspeces, attendu, ecart: (v.montant || 0) - attendu };
  });
  const totalVerse = listeVersements.reduce((s, v) => s + v.montant, 0);
  const caisse = {
    especesEncaissees: especesEntre(debut, fin),
    depensesEspeces: depEspecesEntre(debut, fin),
    verse: totalVerse,
  };
  caisse.resteTheorique = caisse.especesEncaissees - caisse.depensesEspeces - caisse.verse;
  // Jours de recettes déjà couverts par un versement (quelle que soit sa date de dépôt).
  const couverts = new Set();
  for (const v of versementsActifs) {
    if (!v.periodeDebut) continue;
    for (const d of joursEntre(v.periodeDebut, v.periodeFin || v.periodeDebut)) couverts.add(d);
  }
  const joursListe = [...parJour.values()].sort((a, b) => a.date.localeCompare(b.date))
    .map(j => ({ ...j, couvertParVersement: couverts.has(j.date) }));

  const result = {
    debut, fin, nbJours: jours.length,
    reperes: REPERES,
    recettes, nourriture, boissons, depenses: depensesResume, compte, achats,
    versements: { liste: listeVersements, total: totalVerse, nb: listeVersements.length },
    caisse,
    parJour: joursListe,
    stock: etatStock ? { parType: etatStock.parType, totaux: etatStock.totaux } : null,
  };
  result.pistes = pistesEconomie(result);
  return result;
}

const fp = (v) => String(v).replace('.', ',');
const fmt = (n) => Math.round(n || 0).toLocaleString('fr-FR').replace(/ | /g, ' ');
const LIB_CAT = { 'marche-vivres': 'Marché / vivres', 'achat-boissons': 'Achat boissons', emballages: 'Emballages', 'hygiene-entretien': 'Hygiène / entretien', gaz: 'Gaz', transport: 'Transport', 'electricite-eau': 'Électricité / eau', loyer: 'Loyer', salaires: 'Salaires', 'entretien-materiel': 'Entretien / matériel', autre: 'Autre' };
const LIB_TYPE = { eau: 'Eau', jus: 'Jus', soda: 'Sucreries / sodas', biere: 'Bières', vin: 'Vins', champagne: 'Champagnes', spiritueux: 'Spiritueux', chaud: 'Boissons chaudes', autre: 'Autres boissons' };

// Pistes d'économie : constats chiffrés et ce qu'on peut faire, du plus important au moins important.
// niveau : 'alerte' (à traiter), 'attention' (à surveiller), 'info' (saisie à compléter / repère).
function pistesEconomie(r) {
  const pistes = [];
  const add = (niveau, titre, texte, montant = null) => pistes.push({ niveau, titre, texte, montant });
  const [repereBas, repereHaut] = REPERES.coutNourriturePct;

  if (r.nourriture.ca > 0 && r.nourriture.coutMarche > 0) {
    const p = r.nourriture.coutPct;
    if (p > repereHaut) {
      add('alerte', `Le marché vivrier coûte ${fp(p)} % des recettes nourriture`,
        `Repère courant : ${repereBas} à ${repereHaut} %. Revenir à ${repereHaut} % ferait ${fmt(r.nourriture.coutMarche - (r.nourriture.ca * repereHaut) / 100)} d'économie sur la période. Vérifiez les quantités achetées, les pertes, les portions servies et les prix des plats.`,
        Math.round(r.nourriture.coutMarche - (r.nourriture.ca * repereHaut) / 100));
    } else if (p > repereBas) {
      add('attention', `Le marché vivrier coûte ${fp(p)} % des recettes nourriture`, `Dans la fourchette courante (${repereBas} à ${repereHaut} %), mais à surveiller.`);
    }
  } else if (r.nourriture.ca > 0 && r.nourriture.joursAvecVente > 0) {
    add('info', 'Aucun achat du marché saisi sur la période', 'Sans les dépenses du marché vivrier, la rentabilité de la nourriture paraît meilleure qu\'elle n\'est. Saisissez-les dans Dépenses → Marché / vivres.');
  }

  const aNegocier = r.achats.articles.filter(a => a.nbAchats >= 2 && a.ecartPct >= REPERES.ecartPrixPct && a.economiePossible > 0)
    .sort((a, b) => b.economiePossible - a.economiePossible);
  for (const a of aNegocier.slice(0, 5)) {
    add('attention', `${a.article} : payé de ${fmt(a.prixMin)} à ${fmt(a.prixMax)} le ${a.unite} (+${a.ecartPct} %)`,
      `Toujours au meilleur prix, l'économie aurait été de ${fmt(a.economiePossible)} sur la période.${a.meilleurFournisseur ? ` Meilleur prix obtenu chez ${a.meilleurFournisseur}.` : ''} Négociez un prix fixe avec un fournisseur ou achetez en plus grande quantité.`,
      a.economiePossible);
  }

  const detaille = r.achats.totalDetaille;
  if (detaille > 0 && r.achats.articles.length >= 4) {
    const top = r.achats.articles.slice(0, 3);
    const partTop = pct(top.reduce((s, a) => s + a.montant, 0), detaille);
    if (partTop >= 40) {
      add('info', `${top.map(a => a.article).join(', ')} : ${fp(partTop)} % des achats détaillés`, 'Ce sont les produits sur lesquels un meilleur fournisseur rapporterait le plus.');
    }
  }
  const marcheNonDetaille = r.achats.nonDetaille['marche-vivres'] || 0;
  if (marcheNonDetaille > 0 && r.nourriture.coutMarche > 0 && marcheNonDetaille / r.nourriture.coutMarche >= 0.3) {
    add('info', `${fp(pct(marcheNonDetaille, r.nourriture.coutMarche))} % du marché vivrier saisi sans le détail des produits`,
      'Pour savoir quels produits coûtent le plus, saisissez le détail (produit, quantité, prix) dans la dépense.');
  }

  for (const b of r.boissons.aPerte) {
    add('alerte', `${b.nom} vendue à perte ou sans marge`, `Achetée ${fmt(b.prixAchat)}, vendue ${fmt(b.prixVente)}. Corrigez le prix de vente (Menu) ou le prix d'achat s'il est faux.`);
  }
  for (const t of r.boissons.types) {
    if (t.ca > 0 && t.caSansCout === 0 && t.margePct !== null && t.margePct < REPERES.margeBoissonPct) {
      add('attention', `${LIB_TYPE[t.type] || t.type} : marge de ${fp(t.margePct)} % seulement`, `Repère : au moins ${REPERES.margeBoissonPct} %. Revoir le prix de vente ou chercher un fournisseur moins cher.`);
    }
  }
  if (r.boissons.caSansCout > 0) {
    add('info', `${r.boissons.sansPrixAchat.length} boisson(s) vendue(s) sans prix d'achat connu`,
      `${fmt(r.boissons.caSansCout)} de ventes dont on ne connaît pas le coût : leur marge n'est pas comptée. Renseignez les prix d'achat (bouton « Prix d'achat des boissons »).`);
  }

  if (r.compte.recettes > 0 && r.compte.fraisGenerauxPct > REPERES.fraisGenerauxPct) {
    const top = r.depenses.parCategorie.filter(c => c.groupe === 'frais-generaux').slice(0, 2);
    add('attention', `Frais généraux : ${fp(r.compte.fraisGenerauxPct)} % des recettes`,
      `Les plus gros postes : ${top.map(c => `${LIB_CAT[c.categorie] || c.categorie} (${fmt(c.montant)})`).join(', ')}.`);
  }

  for (const v of r.versements.liste.filter(x => x.ecart !== undefined && x.ecart < 0)) {
    add('alerte', `Versement ${v.reference} : ${fmt(-v.ecart)} de moins que prévu`,
      `Espèces encaissées des jours couverts ${fmt(v.especesCouvertes)} − dépenses payées en espèces ${fmt(v.depensesEspecesCouvertes)} = ${fmt(v.attendu)} attendus, ${fmt(v.montant)} versés.`,
      -v.ecart);
  }
  if (r.caisse.resteTheorique > 0 && r.caisse.especesEncaissees > 0 && r.nbJours > 1) {
    add('info', `${fmt(r.caisse.resteTheorique)} d'espèces pas encore versées`, 'Espèces encaissées − dépenses payées en espèces − versements de la période. Si ce montant n\'est plus en caisse, il manque.');
  }

  const ordre = { alerte: 0, attention: 1, info: 2 };
  return pistes.sort((a, b) => ordre[a.niveau] - ordre[b.niveau] || (b.montant || 0) - (a.montant || 0));
}

module.exports = { computeRentabilite, prixAchatBoissons, analyserAchats, pistesEconomie, cleArticle, REPERES };
