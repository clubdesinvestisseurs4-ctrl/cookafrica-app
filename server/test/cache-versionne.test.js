// Cache juste sur plusieurs serveurs (utils/cacheVersionne.js) — Firestore simulé.
// Deux « serveurs » = deux copies des modules cache + cacheVersionne, une seule base.
const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');

const docs = new Map(); // _meta/<id> → données
let lecturesCollection = 0;
const fauxDb = {
  collection: () => ({
    doc: (id) => ({
      get: async () => ({ exists: docs.has(id), data: () => docs.get(id) }),
      set: async (data) => {
        const avant = docs.get(id) || {};
        docs.set(id, { ...avant, ...data, v: (avant.v || 0) + data.v.__inc });
      },
    }),
  }),
};
require.cache[require.resolve('../firebase-admin')] = {
  id: 'firebase-admin', loaded: true,
  exports: { db: fauxDb, FieldValue: { increment: (n) => ({ __inc: n }) } },
};

function nouveauServeur() {
  for (const m of ['../utils/cache', '../utils/cacheVersionne']) delete require.cache[require.resolve(m)];
  return require(path.join(__dirname, '../utils/cacheVersionne'));
}

test('une saisie faite sur un serveur est vue tout de suite par l\'autre', async () => {
  const render = nouveauServeur();
  const aws = nouveauServeur();
  let saisies = ['entrée 1'];
  const charger = async () => { lecturesCollection++; return saisies.slice(); };

  assert.deepStrictEqual(await render.lireVersionne('stock', charger), ['entrée 1']);
  assert.deepStrictEqual(await aws.lireVersionne('stock', charger), ['entrée 1']);
  const avant = lecturesCollection;
  await aws.lireVersionne('stock', charger);
  assert.strictEqual(lecturesCollection, avant, 'sans écriture, la collection n\'est pas relue');

  // Suppression reçue par AWS : Render doit la voir aussi.
  saisies = [];
  await aws.marquerModifie('stock');
  assert.deepStrictEqual(await render.lireVersionne('stock', charger), []);
  assert.deepStrictEqual(await aws.lireVersionne('stock', charger), []);
});
