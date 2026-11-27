// Boissons par type (eau, jus, vin…) — logique pure, sans Firestore.
const test = require('node:test');
const assert = require('node:assert');

const { deviner, typeDeMenu, validerTypeBoisson, boissonsParType } = require('../utils/typesBoisson');

test('type déduit du nom des boissons réelles du menu', () => {
  assert.strictEqual(deviner('Celeste 0.5 L'), 'eau');
  assert.strictEqual(deviner('Kirène 1.5 L'), 'eau');
  assert.strictEqual(deviner('Perrier petit'), 'eau');
  assert.strictEqual(deviner('Jus naturel Pastèque'), 'jus');
  assert.strictEqual(deviner('Jus de Tomi'), 'jus');
  assert.strictEqual(deviner('Château Beaudeville'), 'vin');
  assert.strictEqual(deviner('Mouton Cadet'), 'vin');
  assert.strictEqual(deviner('Champagne Laurent-Perrier'), 'champagne'); // pas « eau » (Perrier)
  assert.strictEqual(deviner('Moët & Chandon Impérial'), 'champagne');
  assert.strictEqual(deviner('Heineken (Bière)'), 'biere');
  assert.strictEqual(deviner("Jack Daniel's"), 'spiritueux');
  assert.strictEqual(deviner('Coca World'), 'soda');
  assert.strictEqual(deviner('Thé'), 'chaud');
  assert.strictEqual(deviner('ZomKom'), 'autre');
});

test('le type choisi par l\'admin passe avant le nom', () => {
  assert.strictEqual(typeDeMenu({ nom: 'ZomKom', typeBoisson: 'jus' }), 'jus');
  assert.strictEqual(typeDeMenu({ nom: 'Celeste 0.5 L', typeBoisson: null }), 'eau');
  assert.strictEqual(typeDeMenu({ nom: 'Celeste 0.5 L', typeBoisson: 'nimporte' }), 'eau');
});

test('validation du type envoyé par le formulaire', () => {
  assert.deepStrictEqual(validerTypeBoisson(undefined), { absent: true });
  assert.deepStrictEqual(validerTypeBoisson(''), { value: null });
  assert.deepStrictEqual(validerTypeBoisson('vin'), { value: 'vin' });
  assert.match(validerTypeBoisson('whisky').error, /invalide/);
});

test('ventes par type, par article et jour par jour (jours sans vente compris)', () => {
  const menu = [
    { id: 'e1', nom: 'Celeste 0.5 L', categorie: 'Boissons' },
    { id: 'v1', nom: 'Mouton Cadet', categorie: 'Boissons' },
    { id: 'z1', nom: 'ZomKom', categorie: 'Boissons', typeBoisson: 'jus' },
  ];
  const factures = [
    { date: '2026-11-01', items: [
      { menuItemId: 'e1', nom: 'Celeste 0.5 L', categorie: 'Boissons', quantite: 3, sousTotal: 3000 },
      { menuItemId: 'p1', nom: 'Attiéké', categorie: 'Plats', quantite: 2, sousTotal: 4000 },
    ] },
    { date: '2026-11-03', items: [
      { menuItemId: 'v1', nom: 'Ancien nom du vin', categorie: 'Boissons', quantite: 1, sousTotal: 35000 },
      { menuItemId: 'z1', nom: 'ZomKom', categorie: 'Boissons', quantite: 2, sousTotal: 6000 },
      { menuItemId: 'e1', nom: 'Celeste 0.5 L', categorie: 'Boissons', quantite: 1, sousTotal: 1000 },
      { nom: 'Jus naturel Bissap', categorie: 'Boissons', quantite: 1, sousTotal: 2000 }, // hors menu
    ] },
  ];
  const r = boissonsParType({ factures, menu, debut: '2026-11-01', fin: '2026-11-03' });
  const t = Object.fromEntries(r.types.map(x => [x.type, x]));

  assert.deepStrictEqual([t.eau.quantite, t.eau.total], [4, 4000]);
  assert.deepStrictEqual([t.vin.quantite, t.vin.total], [1, 35000]);
  assert.deepStrictEqual([t.jus.quantite, t.jus.total], [3, 8000]);
  assert.strictEqual(t.vin.articles[0].nom, 'Mouton Cadet'); // nom actuel du menu
  assert.deepStrictEqual(r.totaux, { quantite: 8, total: 47000 }); // plats exclus

  assert.deepStrictEqual(r.parJour.map(j => j.date), ['2026-11-01', '2026-11-02', '2026-11-03']);
  assert.strictEqual(r.parJour[1].quantite, 0);
  assert.deepStrictEqual(r.parJour[2].parType.eau, { quantite: 1, total: 1000 });
  assert.deepStrictEqual(r.parJour[2].parType.jus, { quantite: 3, total: 8000 });
});
