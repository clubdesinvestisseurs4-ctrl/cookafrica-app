// Le nombre d'emportés du rapport doit être exactement celui de la page Facturation
// (bug du 2026-12-02 : le rapport comptait les commandes du canal en ligne, facturées ou non,
// la facturation comptait les factures).
const test = require('node:test');
const assert = require('node:assert');
const { statsParMode, modeDeFacture, estSupplement, comptesParJour } = require('../utils/bilan');

const PLAT = { nom: 'Attiéké poisson', categorie: 'Plats', quantite: 2, sousTotal: 6000 };
const BOISSON = { nom: 'Coca', categorie: 'Boissons', quantite: 1, sousTotal: 1000 };
const RIZ = { nom: 'Riz', categorie: 'Accompagnement', quantite: 1, sousTotal: 500 };

const commandes = [
  { id: 'c1', source: 'en-ligne', modeConsommation: 'a-emporter', items: [PLAT] },            // facturée
  { id: 'c2', source: 'en-ligne', modeConsommation: 'a-emporter', items: [PLAT] },            // PAS facturée
  { id: 'c3', source: 'sur-place', modeConsommation: 'a-emporter', items: [PLAT, BOISSON] },  // serveur, emportée
  { id: 'c4', source: 'sur-place', modeConsommation: 'sur-place', items: [PLAT, BOISSON] },
  { id: 'c5', source: 'en-ligne', modeConsommation: 'a-emporter', supplement: true, items: [RIZ] }, // supplément
];
const factures = [
  { id: 'f1', commandeId: 'c1', items: [PLAT], total: 6000 },
  { id: 'f3', commandeId: 'c3', items: [PLAT, BOISSON], total: 7000 },
  { id: 'f4', commandeId: 'c4', items: [PLAT, BOISSON], total: 7000 },
  { id: 'f5', commandeId: 'c5', items: [RIZ], total: 500 },
];

test('rapport et facturation comptent les mêmes emportés', () => {
  const byId = new Map(commandes.map(c => [c.id, c]));

  // Rapport (routes/stats.js -> commandesAEmporter / platsAEmporter).
  const rapport = statsParMode(factures, byId).parMode['a-emporter'];

  // Page Facturation (client renderResumeModesFactures sur GET /api/factures enrichi).
  const lignes = factures.map(f => ({ ...f, modeConsommation: modeDeFacture(f, byId), supplement: estSupplement(byId.get(f.commandeId)) }));
  const emportees = lignes.filter(f => f.modeConsommation === 'a-emporter');
  const facturation = {
    commandes: emportees.filter(f => !f.supplement).length,
    supplements: emportees.filter(f => f.supplement).length,
    plats: emportees.flatMap(f => f.items).filter(i => i.categorie !== 'Boissons').reduce((s, i) => s + i.quantite, 0),
  };

  assert.strictEqual(rapport.commandes, 2);        // c1 + c3 (pas c2 non facturée, pas le supplément)
  assert.strictEqual(facturation.commandes, rapport.commandes);
  assert.strictEqual(facturation.supplements, rapport.supplements);
  assert.strictEqual(facturation.plats, rapport.platsQte);
  assert.strictEqual(rapport.platsQte, 5);          // 2 + 2 plats + 1 riz

  // L'ancien calcul (commandes en ligne, facturées ou non) donnait 3 : c1, c2 et c5.
  const ancien = commandes.filter(c => c.source === 'en-ligne' && c.modeConsommation === 'a-emporter').length;
  assert.notStrictEqual(ancien, rapport.commandes);
});

test('emportés jour par jour : chaque jour présent, somme = total de la période', () => {
  const byId = new Map(commandes.map(c => [c.id, c]));
  const datees = factures.map((f, i) => ({ ...f, date: i < 2 ? '2026-12-01' : '2026-12-03' }));
  const jours = comptesParJour(datees, byId, '2026-12-01', '2026-12-03');

  assert.deepStrictEqual(jours.map(j => j.date), ['2026-12-01', '2026-12-02', '2026-12-03']);
  // 01/12 : f1 (c1) + f3 (c3) emportées ; 02/12 : rien ; 03/12 : f4 sur place + supplément f5.
  assert.deepStrictEqual(jours[0]['a-emporter'], { commandes: 2, supplements: 0, plats: 4 });
  assert.deepStrictEqual(jours[1]['a-emporter'], { commandes: 0, supplements: 0, plats: 0 });
  assert.deepStrictEqual(jours[2]['a-emporter'], { commandes: 0, supplements: 1, plats: 1 });
  assert.strictEqual(jours[2]['sur-place'].commandes, 1);

  const total = statsParMode(datees, byId).parMode['a-emporter'];
  assert.strictEqual(jours.reduce((s, j) => s + j['a-emporter'].commandes, 0), total.commandes);
  assert.strictEqual(jours.reduce((s, j) => s + j['a-emporter'].plats, 0), total.platsQte);
});
