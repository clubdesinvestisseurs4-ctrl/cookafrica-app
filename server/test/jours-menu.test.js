const test = require('node:test');
const assert = require('node:assert');
const { jourDe, servi, verifierJour, planifierSemaine } = require('../utils/joursMenu');

const SEPT = ['lundi', 'mardi', 'mercredi', 'jeudi', 'vendredi', 'samedi', 'dimanche'];
const plat = (id, nom, joursDisponibles = [], categorie = 'Plats (sauce)') => ({ id, nom, categorie, joursDisponibles });

test('jourDe : date du jour à Abidjan (UTC)', () => {
  assert.strictEqual(jourDe('2026-12-07'), 'lundi');
  assert.strictEqual(jourDe('2026-12-13'), 'dimanche');
  assert.strictEqual(jourDe(new Date('2026-12-09T23:30:00Z')), 'mercredi');
});

test('servi : sauce du jour, plat de la carte, accompagnement', () => {
  assert.strictEqual(servi(plat('a', 'Sauce Zrin', ['jeudi']), 'jeudi'), true);
  assert.strictEqual(servi(plat('a', 'Sauce Zrin', ['jeudi']), 'lundi'), false);
  assert.strictEqual(servi(plat('b', 'Poulet braisé', []), 'lundi'), true);
  assert.strictEqual(servi(plat('c', 'Riz', ['lundi'], 'Accompagnement'), 'mardi'), true);
});

test('verifierJour : refuse une sauce d\'un autre jour, avec ses jours', () => {
  const menu = [plat('z', 'Sauce Zrin', ['jeudi']), plat('p', 'Poulet braisé')];
  assert.strictEqual(verifierJour([{ menuItemId: 'p' }, { menuItemId: 'z' }], menu, 'jeudi'), null);
  assert.match(verifierJour([{ menuItemId: 'z' }], menu, 'lundi'), /Sauce Zrin.*jeudi/);
  assert.strictEqual(verifierJour([{ menuItemId: '' , nom: 'Remise' }], menu, 'lundi'), null);
});

test('planifierSemaine : menu réel du 2026-12-09', () => {
  const menu = [
    plat('1', 'Sauce graine simple'),                                   // aucun jour → lundi + week-end
    plat('2', 'Sauce pistache', ['samedi', 'dimanche']),                // ajout du mardi
    plat('3', 'Sauce graine au coeur de palmier', ['lundi', 'samedi', 'dimanche']), // hors planning
    plat('4', 'Sauce feuille'),                                         // hors planning → week-end
    plat('5', 'Sauce Zrin', ['jeudi']),                                 // déjà bon
    plat('6', 'Poulet braisé', SEPT),                                   // carte : pas touché
    plat('7', 'Yassa poulet', ['vendredi']),                            // pas une sauce : pas touché
    plat('8', 'Riz', SEPT, 'Accompagnement'),
    plat('9', "Sauce N'Tro", ['mercredi']),
    plat('10', 'Sauce Copè', ['mardi', 'samedi', 'dimanche']),
  ];
  const { modifs, manquants } = planifierSemaine(menu);
  const parNom = Object.fromEntries(modifs.map((m) => [m.nom, m.apres]));
  assert.deepStrictEqual(parNom['Sauce graine simple'], ['lundi', 'samedi', 'dimanche']);
  assert.deepStrictEqual(parNom['Sauce pistache'], ['mardi', 'samedi', 'dimanche']);
  assert.deepStrictEqual(parNom['Sauce graine au coeur de palmier'], ['samedi', 'dimanche']);
  assert.deepStrictEqual(parNom['Sauce feuille'], ['samedi', 'dimanche']);
  for (const n of ['Sauce Zrin', 'Poulet braisé', 'Yassa poulet', 'Riz', "Sauce N'Tro", 'Sauce Copè']) {
    assert.ok(!(n in parNom), n);
  }
  assert.ok(manquants.some((m) => m.nom === 'Sauce graine ébrié' && m.jours.join() === 'mercredi'));
});
