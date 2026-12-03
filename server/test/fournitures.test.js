const test = require('node:test');
const assert = require('node:assert');
const { validerArticle, validerMouvement, calculerEtat, nouvellesAlertes } = require('../utils/fournitures');

const articles = [
  { id: 'kleenex', nom: 'Mouchoirs Kleenex', unite: 'paquet', categorie: 'hygiene', seuil: 5 },
  { id: 'omo', nom: 'Omo', unite: 'sachet', categorie: 'entretien', seuil: 3 },
  { id: 'savon', nom: 'Savon liquide', unite: 'bidon', categorie: 'hygiene', seuil: 1 },
];
const parId = new Map(articles.map(a => [a.id, a]));

test('article : nom, unitÃ© connue, seuil positif', () => {
  assert.deepStrictEqual(validerArticle({ nom: '  Omo   sachet ', unite: 'sachet', seuil: '3' }).data,
    { nom: 'Omo sachet', unite: 'sachet', categorie: 'autre', seuil: 3 });
  assert.ok(validerArticle({ nom: '', unite: 'sachet', seuil: 1 }).error);
  assert.ok(validerArticle({ nom: 'X', unite: 'tonneau', seuil: 1 }).error);
  assert.ok(validerArticle({ nom: 'X', unite: 'piÃ¨ce', seuil: -1 }).error);
});

test('saisie : lignes vides ignorÃ©es, demi-bidon acceptÃ©, comptage Ã  0 â‰  case vide', () => {
  const e = validerMouvement({ date: '2026-12-01', sens: 'entree', lignes: [{ articleId: 'savon', quantite: 1.5 }, { articleId: 'omo', quantite: '' }] }, parId, '2026-12-03');
  assert.deepStrictEqual(e.data.lignes, [{ articleId: 'savon', nom: 'Savon liquide', quantite: 1.5 }]);
  assert.strictEqual(e.data.motif, 'achat');
  const c = validerMouvement({ date: '2026-12-01', sens: 'comptage', lignes: [{ articleId: 'omo', quantite: 0 }, { articleId: 'kleenex', quantite: '' }] }, parId, '2026-12-03');
  assert.deepStrictEqual(c.data.lignes, [{ articleId: 'omo', nom: 'Omo', quantite: 0 }]);
  assert.ok(validerMouvement({ date: '2026-12-04', sens: 'entree', lignes: [{ articleId: 'omo', quantite: 1 }] }, parId, '2026-12-03').error, 'futur');
  assert.ok(validerMouvement({ date: '2026-12-01', sens: 'sortie', lignes: [{ articleId: 'pirate', quantite: 1 }] }, parId, '2026-12-03').error);
  assert.ok(validerMouvement({ date: '2026-12-01', sens: 'sortie', lignes: [{ articleId: 'omo', quantite: 1.234 }] }, parId, '2026-12-03').error);
  assert.ok(validerMouvement({ date: '2026-12-01', sens: 'sortie', motif: 'achat', lignes: [{ articleId: 'omo', quantite: 1 }] }, parId, '2026-12-03').error);
});

const mouvements = [
  { date: '2026-11-20', sens: 'entree', motif: 'achat', lignes: [{ articleId: 'kleenex', quantite: 20 }, { articleId: 'omo', quantite: 10 }] },
  { date: '2026-11-25', sens: 'sortie', motif: 'utilisation', lignes: [{ articleId: 'kleenex', quantite: 4 }] },
  { date: '2026-12-01', sens: 'sortie', motif: 'utilisation', lignes: [{ articleId: 'kleenex', quantite: 2 }, { articleId: 'omo', quantite: 1 }] },
  { date: '2026-12-02', sens: 'sortie', motif: 'utilisation', lignes: [{ articleId: 'kleenex', quantite: 3 }] },
  // Comptage du 02 : il reste 8 Omo au lieu de 9 attendus â†’ 1 utilisÃ© sans Ãªtre notÃ©.
  { date: '2026-12-02', sens: 'comptage', motif: 'stock', lignes: [{ articleId: 'omo', quantite: 8 }] },
  { date: '2026-12-03', sens: 'entree', motif: 'achat', lignes: [{ articleId: 'kleenex', quantite: 5 }] },
  { date: '2026-12-03', sens: 'sortie', motif: 'utilisation', supprime: true, lignes: [{ articleId: 'kleenex', quantite: 99 }] },
];

test('Ã©tat : stock de dÃ©but, entrÃ©es, sorties, Ã©cart au comptage', () => {
  const e = calculerEtat({ articles, mouvements, debut: '2026-12-01', fin: '2026-12-03' });
  const k = e.lignes.find(l => l.articleId === 'kleenex');
  assert.deepStrictEqual([k.stockDebut, k.entrees, k.sorties, k.stockFin], [16, 5, 5, 16]);
  const o = e.lignes.find(l => l.articleId === 'omo');
  assert.deepStrictEqual([o.stockDebut, o.sorties, o.ecart, o.stockFin, o.dernierComptage], [10, 1, 1, 8, '2026-12-02']);
  const s = e.lignes.find(l => l.articleId === 'savon');
  assert.strictEqual(s.niveau, 'inconnu', 'jamais saisi : on ne sait pas');
});

test('jour par jour : stock en fin de journÃ©e et quantitÃ© utilisÃ©e (sorties + Ã©cart)', () => {
  const e = calculerEtat({ articles, mouvements, debut: '2026-12-01', fin: '2026-12-03' });
  assert.deepStrictEqual(e.jours, ['2026-12-01', '2026-12-02', '2026-12-03']);
  const k = e.lignes.find(l => l.articleId === 'kleenex').parJour;
  assert.deepStrictEqual(k['2026-12-01'], { conso: 2, entree: 0, stock: 14 });
  assert.deepStrictEqual(k['2026-12-02'], { conso: 3, entree: 0, stock: 11 });
  assert.deepStrictEqual(k['2026-12-03'], { conso: 0, entree: 5, stock: 16 });
  const o = e.lignes.find(l => l.articleId === 'omo').parJour;
  assert.deepStrictEqual(o['2026-12-02'], { conso: 1, entree: 0, stock: 8 });
  assert.strictEqual(e.lignes.find(l => l.articleId === 'savon').parJour['2026-12-01'].stock, null);
});

test('alerte : au seuil, Ã©puisÃ©, ou moins de 3 jours au rythme actuel', () => {
  // Kleenex : 9 utilisÃ©s en 14 jours (20/11 â†’ 03/12) â‰ˆ 0,64/jour ; 16 en stock â†’ 24 jours : ok.
  let e = calculerEtat({ articles, mouvements, debut: '2026-12-03', fin: '2026-12-03' });
  assert.strictEqual(e.lignes.find(l => l.articleId === 'kleenex').niveau, 'ok');
  assert.strictEqual(e.alertes.length, 0);

  const plus = [...mouvements,
    { date: '2026-12-03', sens: 'sortie', motif: 'utilisation', lignes: [{ articleId: 'kleenex', quantite: 11 }, { articleId: 'omo', quantite: 8 }] }];
  e = calculerEtat({ articles, mouvements: plus, debut: '2026-12-03', fin: '2026-12-03' });
  const k = e.lignes.find(l => l.articleId === 'kleenex');
  assert.deepStrictEqual([k.stockFin, k.niveau], [5, 'bas']); // au seuil
  assert.strictEqual(e.lignes.find(l => l.articleId === 'omo').niveau, 'rupture');
  assert.deepStrictEqual(e.totaux, { articles: 3, rupture: 1, bas: 1, nonSuivis: 1 });

  // Au-dessus du seuil mais consommÃ© vite : 12 en stock, 6 par jour â†’ 2 jours â†’ alerte.
  const rapide = [
    { date: '2026-12-02', sens: 'entree', motif: 'achat', lignes: [{ articleId: 'kleenex', quantite: 24 }] },
    { date: '2026-12-02', sens: 'sortie', motif: 'utilisation', lignes: [{ articleId: 'kleenex', quantite: 6 }] },
    { date: '2026-12-03', sens: 'sortie', motif: 'utilisation', lignes: [{ articleId: 'kleenex', quantite: 6 }] },
  ];
  e = calculerEtat({ articles, mouvements: rapide, debut: '2026-12-03', fin: '2026-12-03' });
  const r = e.lignes.find(l => l.articleId === 'kleenex');
  assert.deepStrictEqual([r.stockFin, r.consommeParJour, r.joursRestants, r.niveau], [12, 6, 2, 'bas']);
});

test('notification : seulement quand un article bascule (pas Ã  chaque saisie)', () => {
  const avant = calculerEtat({ articles, mouvements, debut: '2026-12-03', fin: '2026-12-03' });
  const m1 = [...mouvements, { date: '2026-12-03', sens: 'sortie', motif: 'utilisation', lignes: [{ articleId: 'kleenex', quantite: 12 }] }];
  const apres1 = calculerEtat({ articles, mouvements: m1, debut: '2026-12-03', fin: '2026-12-03' });
  assert.deepStrictEqual(nouvellesAlertes(avant, apres1).map(l => [l.articleId, l.niveau]), [['kleenex', 'bas']]);
  const m2 = [...m1, { date: '2026-12-03', sens: 'sortie', motif: 'utilisation', lignes: [{ articleId: 'kleenex', quantite: 1 }] }];
  const apres2 = calculerEtat({ articles, mouvements: m2, debut: '2026-12-03', fin: '2026-12-03' });
  assert.deepStrictEqual(nouvellesAlertes(apres1, apres2), [], 'dÃ©jÃ  en alerte : pas de nouvelle notification');
  const m3 = [...m2, { date: '2026-12-03', sens: 'sortie', motif: 'utilisation', lignes: [{ articleId: 'kleenex', quantite: 3 }] }];
  const apres3 = calculerEtat({ articles, mouvements: m3, debut: '2026-12-03', fin: '2026-12-03' });
  assert.deepStrictEqual(nouvellesAlertes(apres2, apres3).map(l => l.niveau), ['rupture'], 'bas â†’ Ã©puisÃ© : on prÃ©vient');
});

test('article retirÃ© : gardÃ© dans l\'Ã©tat mais plus dans les alertes', () => {
  const retire = articles.map(a => (a.id === 'omo' ? { ...a, actif: false } : a));
  const m = [...mouvements, { date: '2026-12-03', sens: 'sortie', motif: 'utilisation', lignes: [{ articleId: 'omo', quantite: 8 }] }];
  const e = calculerEtat({ articles: retire, mouvements: m, debut: '2026-12-03', fin: '2026-12-03' });
  assert.strictEqual(e.lignes.find(l => l.articleId === 'omo').niveau, 'rupture');
  assert.strictEqual(e.alertes.length, 0);
});
