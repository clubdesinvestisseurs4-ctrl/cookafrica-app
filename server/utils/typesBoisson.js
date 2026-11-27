// Types de boisson (eau, jus, vin…) pour ventiler les ventes de la catégorie « Boissons » du
// menu. Chaque boisson du menu peut avoir un type choisi par l'admin (champ `typeBoisson`) ;
// sinon il est déduit de son nom (deviner), pour que le rapport soit utile tout de suite sans
// avoir à reclasser les 60 boissons à la main. Logique pure, testée dans
// test/types-boisson.test.js.

const TYPES_BOISSON = ['eau', 'jus', 'soda', 'biere', 'vin', 'champagne', 'spiritueux', 'chaud', 'autre'];

const sansAccents = (s) => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();

// Ordre important : « Champagne Laurent-Perrier » doit finir en champagne, pas en eau (Perrier).
const REGLES = [
  ['chaud', /cappuccino|\bcafe\b|moka|\bthe\b|infusion|chocolat chaud/],
  ['champagne', /champagne|moet|clicquot|feuillatte|laurent-perrier|ruinart|mumm/],
  ['spiritueux', /whisk|vodka|\bgin\b|rhum|cognac|liqueur|baileys|campari|pastis|ricard|j&b|jack daniel|johnnie walker|smirnoff|blue finest|martini|hennessy|chivas|tequila/],
  ['vin', /\bvins?\b|chateau|bordeaux|mouton cadet|chenet|borsao|calvet|castillon|chambeaux|gaillan|huis clos|nuit des anges|pavillon de la reine|reserve|merlot|cabernet|sauvignon|\brose\b/],
  ['biere', /biere|heineken|ivoire|beaufort|flag|castel|guinness|desperados|\b33 export/],
  ['jus', /\bjus\b|tomi|gnamankou|bissap|nectar/],
  ['eau', /\beau\b|celeste|kirene|perrier|awa\b/],
  ['soda', /coca|orangina|schweppes|tonic|sanbitter|youki|fanta|sprite|pepsi|energy|red bull|limonade/],
];

function deviner(nom) {
  const n = sansAccents(nom);
  const regle = REGLES.find(([, re]) => re.test(n));
  return regle ? regle[0] : 'autre';
}

// Type d'un article du menu : celui choisi par l'admin s'il est valide, sinon déduit du nom.
function typeDeMenu(m) {
  return TYPES_BOISSON.includes(m?.typeBoisson) ? m.typeBoisson : deviner(m?.nom);
}

// Valeur envoyée par le formulaire du menu : '' / null = retour au classement automatique.
function validerTypeBoisson(v) {
  if (v === undefined) return { absent: true };
  if (v === '' || v === null) return { value: null };
  return TYPES_BOISSON.includes(v) ? { value: v } : { error: 'Type de boisson invalide' };
}

function joursEntre(debut, fin) {
  const jours = [];
  for (let d = new Date(`${debut}T00:00:00Z`); d <= new Date(`${fin}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + 1)) {
    jours.push(d.toISOString().slice(0, 10));
  }
  return jours;
}

const MAX_JOURS = 400;

// Ventes de boissons par type sur une période : total par type (avec le détail des articles)
// et, jour par jour, quantités et montants par type. `factures` : les ventes de la période
// (déjà filtrées, sans les bons cuisine/bar) ; `menu` : le menu complet, pour retrouver le type
// d'une ligne par son menuItemId (fiable même si la boisson a été renommée depuis).
function boissonsParType({ factures, menu, debut, fin }) {
  const menuById = new Map((menu || []).map(m => [m.id, m]));
  const vide = () => ({ quantite: 0, total: 0 });
  const parType = new Map(TYPES_BOISSON.map(t => [t, { type: t, ...vide(), articles: new Map() }]));
  const parJour = new Map();
  const jour = (date) => {
    if (!parJour.has(date)) parJour.set(date, { date, ...vide(), parType: {} });
    return parJour.get(date);
  };
  if (debut && fin && debut <= fin) {
    const jours = joursEntre(debut, fin);
    if (jours.length <= MAX_JOURS) jours.forEach(jour);
  }

  for (const f of factures || []) {
    for (const item of f.items || []) {
      if (item.categorie !== 'Boissons') continue;
      const m = item.menuItemId ? menuById.get(item.menuItemId) : null;
      const type = m ? typeDeMenu(m) : deviner(item.nom);
      const qte = Number(item.quantite) || 0;
      const montant = Number(item.sousTotal) || 0;

      const t = parType.get(type);
      t.quantite += qte;
      t.total += montant;
      const nom = m?.nom || item.nom;
      if (!t.articles.has(nom)) t.articles.set(nom, { nom, ...vide() });
      const a = t.articles.get(nom);
      a.quantite += qte;
      a.total += montant;

      if (f.date) {
        const j = jour(f.date);
        j.quantite += qte;
        j.total += montant;
        j.parType[type] ||= vide();
        j.parType[type].quantite += qte;
        j.parType[type].total += montant;
      }
    }
  }

  const types = [...parType.values()].map(t => ({
    type: t.type, quantite: t.quantite, total: t.total,
    articles: [...t.articles.values()].sort((a, b) => b.quantite - a.quantite || a.nom.localeCompare(b.nom, 'fr')),
  }));
  return {
    types,
    parJour: [...parJour.values()].sort((a, b) => a.date.localeCompare(b.date)),
    totaux: { quantite: types.reduce((s, t) => s + t.quantite, 0), total: types.reduce((s, t) => s + t.total, 0) },
  };
}

module.exports = { TYPES_BOISSON, deviner, typeDeMenu, validerTypeBoisson, boissonsParType };
