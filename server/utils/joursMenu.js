// Sauces du jour (2026-12-09) : chaque sauce n'est servie que certains jours ; les plats de la
// carte (poulet braisé, kédjénou…) et les accompagnements se commandent tous les jours.
// Champ du menu : joursDisponibles (['lundi', …]). Vide ou les 7 jours = tous les jours.

const JOURS = ['dimanche', 'lundi', 'mardi', 'mercredi', 'jeudi', 'vendredi', 'samedi'];
const SEMAINE = ['lundi', 'mardi', 'mercredi', 'jeudi', 'vendredi'];
const WEEK_END = ['samedi', 'dimanche'];

const sansAccents = (s) => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
const cle = (nom) => sansAccents(nom).replace(/[^a-z0-9]+/g, ' ').trim();

// Jour de la semaine d'une date 'AAAA-MM-JJ' (ou d'un instant) : heure d'Abidjan = UTC.
function jourDe(date = new Date()) {
  const d = typeof date === 'string' ? new Date(`${date.slice(0, 10)}T12:00:00Z`) : date;
  return JOURS[d.getUTCDay()];
}

const estAccompagnement = (m) => sansAccents(m.categorie).includes('accompagnement');

// Le plat est-il servi ce jour-là ?
function servi(m, jour) {
  if (estAccompagnement(m)) return true;
  const jours = Array.isArray(m.joursDisponibles) ? m.joursDisponibles : [];
  return jours.length === 0 || jours.includes(jour);
}

const libelleJours = (jours) => jours.filter((j) => JOURS.includes(j))
  .sort((a, b) => ((JOURS.indexOf(a) + 6) % 7) - ((JOURS.indexOf(b) + 6) % 7)).join(', ');

// Message d'erreur si une ligne de commande contient un plat qui n'est pas du jour.
// `items` : [{ menuItemId }] ; `menu` : plats du menu.
function verifierJour(items, menu, jour) {
  const parId = new Map(menu.map((m) => [m.id, m]));
  for (const i of items || []) {
    const m = i?.menuItemId ? parId.get(i.menuItemId) : null;
    if (m && !servi(m, jour)) return `« ${m.nom} » est servi seulement : ${libelleJours(m.joursDisponibles)}`;
  }
  return null;
}

// Menus du lundi au vendredi donnés par la direction le 2026-12-09 (noms du menu).
const PLANNING_SEMAINE = {
  lundi: ['Sauce Locossoukoua', 'Sauce graine Tikriti', 'Sauce graine simple',
    'Sauce Bieukosseu au poisson', 'Sauce Bieukosseu au poulet', "Sauce Bieukosseu d'escargot"],
  mardi: ['Sauce Copè', 'Sauce Djoumgblé', 'Sauce Gouagouassou', 'Sauce pistache', 'Sauce Gnangnan', 'Akpessi'],
  mercredi: ['Sauce Emeredji', 'Sauce Kokotcha', 'Sauce graine ébrié', "Sauce N'Tro"],
  jeudi: ['Sauce Kplé Baha', 'Sauce Gouin saman', 'Sauce Zrin', 'Sauce Bawin', 'Sauce Téhi saman', 'Sauce Gombo grillé'],
  vendredi: ['Tchep au poisson', 'Tchep au poulet', 'Sauce arachide', 'Sauce Soumara Lafri', 'Sauce arachide Da'],
};

// Calcule les changements à faire sur le menu pour appliquer le planning. Le week-end n'est
// pas touché : un plat garde ses jours de samedi/dimanche (aucun jour noté = tous les jours,
// donc samedi et dimanche). Une sauce hors planning n'est plus servie en semaine.
// Retourne { modifs: [{ id, nom, avant, apres }], manquants: [noms du planning absents du menu] }.
function planifierSemaine(menu, planning = PLANNING_SEMAINE) {
  const joursParCle = new Map();
  for (const jour of SEMAINE) {
    for (const nom of planning[jour] || []) {
      const k = cle(nom);
      if (!joursParCle.has(k)) joursParCle.set(k, { nom, jours: [] });
      joursParCle.get(k).jours.push(jour);
    }
  }
  const trouves = new Set();
  const modifs = [];
  for (const m of menu) {
    if (estAccompagnement(m)) continue;
    const avant = Array.isArray(m.joursDisponibles) ? m.joursDisponibles : [];
    const weekEnd = avant.length === 0 ? WEEK_END : WEEK_END.filter((j) => avant.includes(j));
    const prevu = joursParCle.get(cle(m.nom));
    let apres;
    if (prevu) {
      trouves.add(cle(m.nom));
      apres = [...prevu.jours, ...weekEnd];
    } else if (/^sauce\b/.test(cle(m.nom))) {
      apres = weekEnd;
      if (apres.length === 0) continue; // sauce déjà réservée à aucun jour du week-end : on n'y touche pas
    } else {
      continue; // plat de la carte : servi comme avant
    }
    const egal = apres.length === avant.length && apres.every((j) => avant.includes(j));
    if (!egal) modifs.push({ id: m.id, nom: m.nom, avant, apres });
  }
  const manquants = [...joursParCle.entries()].filter(([k]) => !trouves.has(k))
    .map(([, v]) => ({ nom: v.nom, jours: v.jours }));
  return { modifs, manquants };
}

module.exports = { JOURS, jourDe, servi, verifierJour, libelleJours, PLANNING_SEMAINE, planifierSemaine };
