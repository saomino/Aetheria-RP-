/* =====================================================================
   AETHERIA — configuration
   1) Colle ici l'URL et la clé "anon public" de ton projet Supabase
      (Supabase > Project Settings > API).
   2) Tant que ces deux champs sont vides, le site tourne en MODE DÉMO :
      tout est enregistré seulement dans ton navigateur.
   ===================================================================== */

window.AETHERIA_CONFIG = {
  SUPABASE_URL: "https://jipcoqcbjvhtaqrbgsud.supabase.co",
  SUPABASE_ANON_KEY: "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImppcGNvcWNianZodGFxcmJnc3VkIiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTM0ODE4MTIsImV4cCI6MjEwOTA1NzgxMn0.DqwtapVPqqA6lyt4UhpUOzqdLa4AAY7Y9SfdVE59RWw",   // clé publique "anon", sans danger

  NOM_SITE: "Aetheria",
  SOUS_TITRE: "Encyclopédie du monde & des légendes",

  /* Catégories du site.
     - id : lettres minuscules, chiffres et tirets seulement (ne pas changer une fois utilisé)
     - champs : suggestions de cases pour la fiche (le joueur peut en ajouter d'autres)
     - adminSeulement : seuls les admins peuvent publier dans cette catégorie
     - chronologie : affiche les fiches sur une frise, triées par année            */
  CATEGORIES: [
    { id: "personnages", nom: "Personnages", icone: "⚔", description: "Héros, vilains, figures du monde et personnages joueurs.",
      champs: ["Joueur", "Race / Peuple", "Âge", "Rôle / Classe", "Affiliation", "Statut", "Lieu d'origine"] },
    { id: "monde", nom: "Le Monde", icone: "🗺", description: "Continents, royaumes, villes et lieux remarquables.",
      champs: ["Type de lieu", "Région", "Dirigeant", "Population", "Climat", "Danger"] },
    { id: "peuples", nom: "Peuples & Races", icone: "👁", description: "Les peuples qui habitent Aetheria, leurs coutumes et leurs langues.",
      champs: ["Espérance de vie", "Taille moyenne", "Langue", "Territoires", "Affinité magique"] },
    { id: "bestiaire", nom: "Bestiaire", icone: "🐉", description: "Créatures, monstres et animaux du monde.",
      champs: ["Habitat", "Taille", "Dangerosité", "Comportement", "Faiblesses", "Rareté"] },
    { id: "magie", nom: "Magie", icone: "✦", description: "Écoles, sorts, rituels et lois de la magie.",
      champs: ["École", "Niveau / Rang", "Source", "Coût", "Portée", "Effets secondaires"] },
    { id: "factions", nom: "Factions & Guildes", icone: "⚑", description: "Ordres, guildes, clans, cultes et organisations.",
      champs: ["Chef", "Siège", "Membres", "Objectifs", "Alliés", "Ennemis"] },
    { id: "divinites", nom: "Divinités & Croyances", icone: "☀", description: "Dieux, panthéons, religions et mythes.",
      champs: ["Domaine", "Symbole", "Alignement", "Fidèles", "Lieux saints"] },
    { id: "objets", nom: "Objets & Artefacts", icone: "🗡", description: "Armes légendaires, reliques, artefacts et objets rares.",
      champs: ["Type", "Rareté", "Propriétaire actuel", "Pouvoirs", "Origine"] },
    { id: "histoire", nom: "Chronologie", icone: "⌛", description: "Les grands événements de l'histoire d'Aetheria.", chronologie: true,
      champs: ["Ère", "Lieu", "Acteurs principaux", "Conséquences"] },
    { id: "chroniques", nom: "Chroniques RP", icone: "✎", description: "Récits et résumés des parties de RP.",
      champs: ["Date de la partie", "Participants", "Lieu", "Arc / Campagne"] },
    { id: "regles", nom: "Règles du RP", icone: "§", description: "Règlement, système de jeu et conseils aux joueurs.", adminSeulement: true,
      champs: [] }
  ],

  /* Les mondes du site. Le bouton en haut de l'écran passe de l'un à l'autre.
     - id : ne plus le changer une fois utilisé (il est écrit dans chaque fiche)
     - les catégories de CATEGORIES_PARTAGEES sont visibles dans TOUS les mondes */
  MONDES: [
    { id: "aetheria",  nom: "Aetheria",  sousTitre: "Encyclopédie du monde & des légendes", icone: "✧" },
    { id: "veltarion", nom: "Veltarion", sousTitre: "Encyclopédie du monde & des légendes", icone: "✦" }
  ],
  CATEGORIES_PARTAGEES: ["personnages"]
};

/* Monde choisi : ?monde=veltarion dans l'adresse, sinon le dernier choisi, sinon le premier */
(function (c) {
  var ids = (c.MONDES || []).map(function (m) { return m.id; });
  var choix = null;
  try { var q = (location.search.match(/[?&]monde=([a-z0-9-]+)/) || [])[1]; if (q && ids.indexOf(q) >= 0) { choix = q; localStorage.setItem("aetheria_monde", q); } } catch (e) {}
  try { if (!choix) { var l = localStorage.getItem("aetheria_monde"); if (l && ids.indexOf(l) >= 0) choix = l; } } catch (e) {}
  var m = (c.MONDES || []).filter(function (x) { return x.id === (choix || ids[0]); })[0];
  if (!m) return;
  c.MONDE = m.id; c.MONDE_ICONE = m.icone || "✧";
  c.NOM_SITE = m.nom; if (m.sousTitre) c.SOUS_TITRE = m.sousTitre;
  try { document.title = m.nom; document.documentElement.setAttribute("data-monde", m.id); var pied = document.querySelector(".pied"); if (pied) pied.textContent = m.nom + " · encyclopédie collaborative"; } catch (e) {}
})(window.AETHERIA_CONFIG);
