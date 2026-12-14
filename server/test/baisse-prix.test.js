// Baisse de prix sous le tarif du menu = code admin (utils/discountPin.js#lignesBaissees).
const test = require('node:test');
const assert = require('node:assert');
const { lignesBaissees } = require('../utils/discountPin');

const menu = [{ id: 'poulet', prix: 5000 }, { id: 'jus', prix: 1000 }];
const ligne = (menuItemId, prix, nom = menuItemId) => ({ menuItemId, nom, prix, quantite: 1 });

test('monter un prix ou garder le tarif : pas de code', () => {
  assert.deepStrictEqual(lignesBaissees([ligne('poulet', 5000), ligne('jus', 1500)], menu), []);
});

test('baisser sous le tarif du menu : code demandé', () => {
  const r = lignesBaissees([ligne('poulet', 4000), ligne('jus', 1000)], menu);
  assert.deepStrictEqual(r, [{ menuItemId: 'poulet', nom: 'poulet', prix: 4000, tarif: 5000 }]);
});

test('une baisse déjà autorisée n\'est pas redemandée, la baisser encore si', () => {
  const avant = [ligne('poulet', 4000)];
  assert.deepStrictEqual(lignesBaissees([ligne('poulet', 4000)], menu, avant), []);
  assert.strictEqual(lignesBaissees([ligne('poulet', 3500)], menu, avant).length, 1);
});

test('bon cadeau et article hors carte : pas concernés', () => {
  const cadeau = { menuItemId: '', nom: 'Bon cadeau X', prix: -1000, quantite: 1 };
  assert.deepStrictEqual(lignesBaissees([cadeau, ligne('inconnu', 1)], menu), []);
});
