// Application unique du planning de la semaine (utils/joursMenu.js) au menu en base, au
// démarrage du serveur. Marqueur config/planningMenu : ne s'applique qu'une fois par version,
// pour ne jamais écraser ensuite les jours que l'admin change lui-même dans le menu.
const { db } = require('../firebase-admin');
const cache = require('./cache');
const { planifierSemaine } = require('./joursMenu');

const VERSION = '2026-12-09';

async function appliquerPlanningMenu() {
  const marqueur = db.collection('config').doc('planningMenu');
  const deja = await marqueur.get();
  if (deja.exists && deja.data()?.version === VERSION) return null;

  const snap = await db.collection('menu').get();
  const menu = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
  const { modifs, manquants } = planifierSemaine(menu);
  const now = new Date().toISOString();

  for (const m of modifs) {
    await db.collection('menu').doc(m.id).update({ joursDisponibles: m.apres, updatedAt: now });
  }

  // Sauce du planning absente du menu : créée sur le modèle d'une sauce voisine (même prix,
  // même catégorie) ; l'admin corrige le prix au besoin dans Menu.
  const crees = [];
  for (const { nom, jours } of manquants) {
    const modele = menu.find((m) => /graine simple/i.test(m.nom))
      || menu.find((m) => /^sauce/i.test(m.nom));
    if (!modele) continue;
    const data = {
      nom, categorie: modele.categorie, prix: Number(modele.prix) || 0, description: '',
      disponible: true, enLigne: modele.enLigne !== false, joursDisponibles: jours,
      prixAchat: null, typeBoisson: null, createdAt: now, updatedAt: now,
    };
    await db.collection('menu').add(data);
    crees.push(nom);
  }

  await marqueur.set({ version: VERSION, appliqueLe: now, modifies: modifs.length, crees });
  cache.del('menu:list', 'public:menu');
  return { modifs, crees };
}

module.exports = { appliquerPlanningMenu, VERSION };
