// Rentabilité, achats détaillés et versements — logique pure, sans Firestore.
const test = require('node:test');
const assert = require('node:assert');

const { computeRentabilite, prixAchatBoissons, analyserAchats, coutParElement } = require('../utils/rentabilite');
const { validerVersement, especesAVerser } = require('../utils/versements');
const { validateDepense } = require('../utils/depenses');

const MENU = [
  { id: 'attieke', nom: 'Attiéké poisson', categorie: 'Plats', prix: 3000 },
  { id: 'eau', nom: 'Eau Celeste 1.5 L', categorie: 'Boissons', prix: 1000, prixAchat: 400 },
  { id: 'coca', nom: 'Coca-Cola', categorie: 'Boissons', prix: 1000 },
  { id: 'flag', nom: 'Flag', categorie: 'Boissons', prix: 1000, prixAchat: 1100 },
];
const ligne = (menuItemId, quantite, prix, categorie) => ({ menuItemId, nom: menuItemId, quantite, sousTotal: quantite * prix, categorie });

const FACTURES = [
  { id: 'f1', type: 'facture', statut: 'payee', date: '2026-12-01', modePaiement: 'especes', total: 9500,
    items: [ligne('attieke', 2, 3000, 'Plats'), ligne('eau', 2, 1000, 'Boissons'), ligne('coca', 1, 1000, 'Boissons'), ligne('flag', 1, 1000, 'Boissons'), { nom: 'Remise 10 %', categorie: 'Remise', quantite: 1, sousTotal: -500 }] },
  { id: 'f2', type: 'facture', statut: 'payee', date: '2026-12-02', modePaiement: 'mobile', total: 3000, items: [ligne('attieke', 1, 3000, 'Plats')] },
  { id: 'f3', type: 'facture', statut: 'partielle', reste: 3000, date: '2026-12-02', total: 3000, items: [ligne('attieke', 1, 3000, 'Plats')] },
  // Hors période, mais couverte par le versement du 2026-12-01 :
  { id: 'f0', type: 'facture', statut: 'payee', date: '2026-11-30', modePaiement: 'especes', total: 10000, items: [ligne('attieke', 3, 3000, 'Plats'), ligne('eau', 1, 1000, 'Boissons')] },
];
const DEPENSES = [
  { date: '2026-12-01', categorie: 'marche-vivres', montant: 4000, modePaiement: 'especes', fournisseur: 'Mama Adjo',
    lignes: [{ article: 'Tomate', unite: 'kg', quantite: 2, prixUnitaire: 1000, montant: 2000 }, { article: 'Poisson', unite: 'kg', quantite: 1, prixUnitaire: 2000, montant: 2000 }] },
  { date: '2026-12-02', categorie: 'marche-vivres', montant: 3000, modePaiement: 'especes', fournisseur: 'Marché Adjamé',
    lignes: [{ article: 'tomate ', unite: 'KG', quantite: 2, prixUnitaire: 1500, montant: 3000 }] },
  { date: '2026-12-02', categorie: 'emballages', montant: 1500, modePaiement: 'especes', libelle: 'Bols et sachets' },
  { date: '2026-12-02', categorie: 'salaires', montant: 2000, modePaiement: 'mobile' },
  { date: '2026-12-02', categorie: 'gaz', montant: 999, modePaiement: 'especes', supprimee: true },
  { date: '2026-11-30', categorie: 'marche-vivres', montant: 1000, modePaiement: 'especes' },
];
const VERSEMENTS = [
  { id: 'v1', date: '2026-12-01', reference: 'BRD-001', montant: 8500, periodeDebut: '2026-11-30', periodeFin: '2026-11-30' },
];

const calcul = () => computeRentabilite({
  factures: FACTURES, menu: MENU, depenses: DEPENSES, mouvementsBoissons: [], versements: VERSEMENTS,
  debut: '2026-12-01', fin: '2026-12-02',
});

test('recettes : nourriture, boissons, remises — factures payées de la période seulement', () => {
  const r = calcul();
  assert.strictEqual(r.recettes.total, 12500);
  assert.strictEqual(r.recettes.nourriture, 9000);
  assert.strictEqual(r.recettes.boissons, 4000);
  assert.strictEqual(r.recettes.remises, -500);
  assert.strictEqual(r.recettes.nonEncaisse, 3000);
  assert.deepStrictEqual(r.recettes.parModePaiement, { especes: 9500, mobile: 3000 });
});

test('boissons par type : coût au prix d\'achat, marge, ventes sans prix d\'achat à part', () => {
  const r = calcul();
  const eau = r.boissons.types.find(t => t.type === 'eau');
  assert.deepStrictEqual([eau.quantite, eau.ca, eau.cout, eau.marge, eau.margePct], [2, 2000, 800, 1200, 60]);
  const soda = r.boissons.types.find(t => t.type === 'soda');
  assert.strictEqual(soda.caSansCout, 1000);
  assert.strictEqual(soda.margePct, null);
  assert.deepStrictEqual(r.boissons.sansPrixAchat.map(a => a.nom), ['Coca-Cola']);
  assert.deepStrictEqual(r.boissons.aPerte.map(a => a.nom), ['Flag']);
  // Marge totale : seulement sur les boissons dont le coût est connu (eau + bière).
  assert.strictEqual(r.boissons.marge, 3000 - 800 - 1100);
});

test('nourriture et compte de résultat : même résultat que le bilan (dépenses supprimées exclues)', () => {
  const r = calcul();
  assert.strictEqual(r.nourriture.coutMarche, 7000);
  assert.strictEqual(r.nourriture.marge, 2000);
  assert.strictEqual(r.compte.fraisGeneraux, 1500);
  assert.strictEqual(r.compte.personnel, 2000);
  assert.strictEqual(r.compte.resultat, 12500 - 7000 - 1500 - 2000);
  assert.strictEqual(r.depenses.total, 10500);
});

test('achats détaillés : regroupés par article malgré casse et espaces, écart de prix et économie possible', () => {
  const r = calcul();
  const tomate = r.achats.articles.find(a => a.article === 'Tomate');
  assert.deepStrictEqual([tomate.nbAchats, tomate.quantite, tomate.montant, tomate.prixMin, tomate.prixMax, tomate.ecartPct, tomate.economiePossible],
    [2, 4, 5000, 1000, 1500, 50, 1000]);
  assert.strictEqual(tomate.meilleurFournisseur, 'Mama Adjo');
  assert.strictEqual(r.achats.articles[0].article, 'Tomate'); // le plus cher en premier
  assert.strictEqual(r.achats.nonDetaille.emballages, 1500);
  assert.ok(r.pistes.some(p => p.titre.startsWith('Tomate')));
});

test('versement rapproché de TOUTES les espèces des jours couverts (les dépenses ne sortent pas de la caisse)', () => {
  const r = calcul();
  const v = r.versements.liste[0];
  // Le marché du 30/11 payé en espèces (1 000) n'est pas déduit : il est financé par un retrait ou le patron.
  assert.deepStrictEqual([v.attendu, v.ecart], [10000, -1500]);
  assert.strictEqual(v.depensesEspecesCouvertes, undefined);
  assert.ok(r.pistes.some(p => p.niveau === 'alerte' && p.titre.includes('BRD-001')));
  const j1 = r.parJour.find(j => j.date === '2026-12-01');
  assert.strictEqual(j1.verse, 8500);
  assert.strictEqual(j1.parType.eau, 2000);
  assert.strictEqual(r.caisse.especesEncaissees, 9500);
  assert.strictEqual(r.caisse.autresPaiements, 3000);
  // Espèces du 01/12 : aucun versement ne couvre encore ce jour.
  assert.strictEqual(r.caisse.resteAVerser, 9500);
});

test('à verser pour des jours choisis : toutes les espèces payées, rien de déduit', () => {
  assert.deepStrictEqual(especesAVerser(FACTURES, '2026-11-30', '2026-12-02'), { especes: 19500, autres: 3000 });
  assert.deepStrictEqual(especesAVerser(FACTURES, '2026-12-02', '2026-12-02'), { especes: 0, autres: 3000 });
});

test('chaque jour de la période figure, même sans vente', () => {
  const r = computeRentabilite({ factures: [], menu: MENU, depenses: [], versements: [], debut: '2026-12-01', fin: '2026-12-03' });
  assert.deepStrictEqual(r.parJour.map(j => j.date), ['2026-12-01', '2026-12-02', '2026-12-03']);
  assert.strictEqual(r.compte.resultat, 0);
});

test('prix d\'achat : celui du menu d\'abord, sinon le dernier saisi au stock avant la fin', () => {
  const mouvements = [
    { sens: 'entree', date: '2026-11-01', lignes: [{ menuItemId: 'coca', prixAchat: 500 }, { menuItemId: 'eau', prixAchat: 300 }] },
    { sens: 'entree', date: '2026-11-20', lignes: [{ menuItemId: 'coca', prixAchat: 550 }] },
    { sens: 'entree', date: '2026-12-20', lignes: [{ menuItemId: 'coca', prixAchat: 999 }] },
  ];
  const p = prixAchatBoissons(MENU, mouvements, '2026-12-02');
  assert.deepStrictEqual(p.get('coca'), { prix: 550, source: 'stock' });
  assert.deepStrictEqual(p.get('eau'), { prix: 400, source: 'menu' });
});

test('analyse des achats : dépenses sans détail comptées à part', () => {
  const a = analyserAchats([{ categorie: 'marche-vivres', montant: 5000 }]);
  assert.deepStrictEqual([a.articles.length, a.totalDetaille, a.nonDetaille['marche-vivres']], [0, 0, 5000]);
});

test('dépense avec détail : montant = somme des lignes, lignes vides ignorées, virgule décimale acceptée', () => {
  const { data } = validateDepense({
    date: '2026-12-01', libelle: 'Marché', categorie: 'marche-vivres', modePaiement: 'especes',
    lignes: [{ article: 'Tomate', quantite: '2,5', unite: 'kg', prixUnitaire: 800 }, { article: '', prixUnitaire: '' }],
  });
  assert.strictEqual(data.montant, 2000);
  assert.deepStrictEqual(data.lignes, [{ article: 'Tomate', unite: 'kg', quantite: 2.5, prixUnitaire: 800, montant: 2000 }]);
  assert.match(validateDepense({ date: '2026-12-01', libelle: 'x', categorie: 'emballages', modePaiement: 'especes', lignes: [{ article: 'Bols', quantite: 0, prixUnitaire: 50 }] }).error, /Quantité/);
  assert.ok(validateDepense({ date: '2026-12-01', libelle: 'Kleenex', categorie: 'hygiene-entretien', modePaiement: 'especes', montant: 1500 }).data);
});

test('versement : référence et montant requis, jours couverts cohérents', () => {
  const ok = validerVersement({ date: '2026-12-02', reference: ' BRD 12 ', montant: '150000', periodeDebut: '2026-11-29', periodeFin: '2026-12-01' }, { today: '2026-12-05' });
  assert.deepStrictEqual(ok.data, { date: '2026-12-02', reference: 'BRD 12', montant: 150000, banque: '', note: '', periodeDebut: '2026-11-29', periodeFin: '2026-12-01' });
  assert.match(validerVersement({ date: '2026-12-02', montant: 5 }).error, /bordereau/);
  assert.match(validerVersement({ date: '2026-12-02', reference: 'A', montant: 0 }).error, /positif/);
  assert.match(validerVersement({ date: '2026-12-02', reference: 'A', montant: 5, periodeDebut: '2026-12-01', periodeFin: '2026-12-03' }).error, /postérieures/);
  assert.match(validerVersement({ date: '2026-12-09', reference: 'A', montant: 5 }, { today: '2026-12-05' }).error, /futur/);
  // Un seul jour couvert : fin = début.
  assert.strictEqual(validerVersement({ date: '2026-12-02', reference: 'A', montant: 5, periodeDebut: '2026-12-01' }).data.periodeFin, '2026-12-01');
});

test('achats « produit + montant » : totalisés, sans comparaison de prix', () => {
  const a = analyserAchats([
    { categorie: 'marche-vivres', date: '2026-12-01', montant: 5000, lignes: [{ article: 'Tomate', montant: 3000 }, { article: 'Oignon', montant: 2000 }] },
    { categorie: 'marche-vivres', date: '2026-12-02', montant: 4000, lignes: [{ article: 'tomate', montant: 4000 }] },
  ]);
  const tomate = a.articles.find(x => x.article.toLowerCase() === 'tomate');
  assert.deepStrictEqual([tomate.montant, tomate.nbAchats, tomate.avecPrix, tomate.economiePossible], [7000, 2, false, 0]);
  assert.strictEqual(a.totalDetaille, 9000);
});

test('coût par élément : dépenses et fournitures rapprochées par le nom', () => {
  const achats = analyserAchats([
    { categorie: 'hygiene-entretien', date: '2026-12-01', montant: 9000, lignes: [{ article: 'OMO', montant: 6000 }, { article: 'Tomates', montant: 3000 }] },
  ]).articles;
  const etat = { lignes: [
    { nom: 'Omo', unite: 'sachet', entrees: 12, sorties: 4, ecart: 1, stockFin: 7 },
    { nom: 'Savon liquide', unite: 'bidon', entrees: 2, sorties: 0, ecart: 0, stockFin: 2 },
    { nom: 'Mouchoirs', unite: 'paquet', entrees: 0, sorties: 0, ecart: 0, stockFin: 0 },
  ] };
  const r = coutParElement(achats, etat);
  const omo = r.lignes.find(l => l.element === 'Omo');
  assert.deepStrictEqual([omo.paye, omo.recu, omo.utilise, omo.coutUnitaire, omo.coutUtilise], [6000, 12, 5, 500, 2500]);
  assert.strictEqual(r.lignes.find(l => l.element === 'Tomates').paye, 3000);
  assert.strictEqual(r.lignes.find(l => l.element === 'Savon liquide').coutUnitaire, null);
  assert.strictEqual(r.lignes.some(l => l.element === 'Mouchoirs'), false);
  assert.deepStrictEqual([r.totalPaye, r.fournituresSansPrix], [9000, 1]);
});

test('reste à verser : rien avant le premier jour couvert par un versement saisi', () => {
  // Versement saisi plus tard (déposé le 03/12) couvrant le 02/12 : le 30/11 et le 01/12, d'avant
  // le début du suivi, sont considérés déjà versés.
  const tard = [{ id: 'v9', date: '2026-12-03', reference: 'BRD-009', montant: 1000, periodeDebut: '2026-12-02', periodeFin: '2026-12-02' }];
  const r = computeRentabilite({ factures: FACTURES, menu: MENU, depenses: DEPENSES, mouvementsBoissons: [], versements: [], tousVersements: tard, debut: '2026-11-30', fin: '2026-12-01' });
  assert.strictEqual(r.caisse.resteAVerser, 0);
  assert.strictEqual(r.caisse.debutSuivi, '2026-12-02');
  // Aucun versement saisi : rien à suivre.
  const vide = computeRentabilite({ factures: FACTURES, menu: MENU, depenses: DEPENSES, mouvementsBoissons: [], versements: [], tousVersements: [], debut: '2026-11-30', fin: '2026-12-01' });
  assert.strictEqual(vide.caisse.resteAVerser, 0);
});
