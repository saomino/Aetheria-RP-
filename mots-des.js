/* =====================================================================
   AETHERIA — analyse des fiches pour les dés
   Le site lit la fiche d'un personnage et cherche ces mots.
   Plus il en trouve (surtout dans le résumé et les cases d'infos),
   plus le bonus de fiche est élevé, jusqu'à BONUS_MAX.

   Tu peux ajouter ou retirer des mots : écris-les en minuscules,
   sans accents. Un mot trouve aussi ses variantes qui commencent pareil
   ("soign" trouve soigner, soigneur, soigne…).
   ===================================================================== */

window.AETHERIA_DES = {
  DE: 15,            // tout le monde lance 1d15
  BONUS_MAX: 40,       // bonus total maximum (racial + expérience), garde-fou
  BONUS_PERSO_MAX: 5,  // bonus d'expérience maximum (« Maître »)
  POINTS_POUR_MAX: 18, // nombre de "points" de mots-clés pour atteindre ce maximum

  /* BONUS RACIAUX (document « Dés • Bonus raciaux • Expérience ») : [attaque, défense, soutien].
     Tous lancent 1d15 + bonus racial + bonus d'expérience, pour chaque caractéristique séparément.
     Le nom est cherché dans la case « Race / Peuple » de la fiche (sans accents ni majuscules).
     Une race absente de cette liste : l'IA déduit son bonus à partir de sa fiche de race. */
  RACES_PROPOSEES: {
    // Classées du plus puissant au plus faible (document « Hiérarchie des races et système de statistiques »)
    "dragon primordial":     [35, 35, 35],   // sommet absolu : 35 + 5 d'expérience = 40, le plafond du système
    "dieu primordial":       [25, 25, 25],   // dieux (Fred, Bélial) : ~10 sous les dragons
    "archange":              [12, 12, 13],   // ~25 sous les dragons
    "archange dechu":        [13, 12, 10],
    "peche capital":         [13, 11, 10],   // même palier que les archanges, profil individuel variable
    "nephilim":              [10, 8, 8],     // à mi-chemin entre archanges et démons
    "demon lie a un peche":  [9, 8, 6],
    "ange lie a une vertu":  [7, 8, 9],
    "demon":                 [6, 5, 3],      // attaque et pression offensive
    "ange":                  [4, 5, 6],      // soutien et protection (même palier que les démons)
    "vampire":               [4, 3, 6],      // 1 à 2 points sous anges/démons, soutien : régénération, sang
    "oni":                   [6, 5, 1],      // berserker : force brute, soutien faible
    "elfe aile":             [6, 6, 3],      // proches des anges et démons : attaque et défense
    "elfe noir":             [5, 5, 2],      // martial : attaque et défense
    "elfe d eau":            [2, 5, 5],      // défense et soutien : barrières, eau, récupération
    "elfe":                  [1, 2, 5],      // elfe ordinaire : magie naturelle, soins, soutien
    "sirene":                [2, 2, 4],
    // Hommes-bêtes : le profil dépend de l'espèce (sinon profil général)
    "hybride humain bete jaguar": [5, 3, 2],
    "hybride humain bete felin":  [5, 3, 2],
    "hybride humain bete tigre":  [5, 3, 1],
    "hybride humain bete ours":   [3, 5, 2],
    "hybride humain bete loup":   [3, 3, 3],
    "hybride humain bete cerf":   [2, 3, 3],
    "hybride humain bete chat":   [2, 2, 2],
    "hybride humain bete":   [3, 2, 1],
    // Humains et leurs branches
    "humain genetiquement modifie": [2, 2, 1],  // variable selon les modifications
    "metamorphe":            [2, 2, 1],      // variable selon la forme
    "hybride humain ent":    [1, 3, 5],      // puissance modeste, soutien très élevé
    "hybride":               [2, 1, 1],
    "humain":                [0, 0, 0],      // plancher du système
  },
  // Cas uniques : pas de bonus racial générique, valeurs individuelles (Juthi)
  CAS_UNIQUES: ["celesto demoniaque"],
  // Mots qui transforment "démon" en "démon lié à un péché" et "ange" en "ange lié à une vertu"
  PECHES: ["peche", "colere", "orgueil", "avarice", "envie", "luxure", "gourmandise", "paresse"],
  VERTUS: ["vertu", "justice", "courage", "sagesse", "temperance", "charite", "esperance", "foi"],
  // Autres façons d'écrire une race → nom officiel
  ALIAS_RACES: {
    "humain bete": "hybride humain bete", "homme bete": "hybride humain bete", "hybride bete": "hybride humain bete",
    "ange dechu": "archange dechu", "dechu": "archange dechu",
    "celeste demoniaque": "celesto demoniaque", "dieu": "dieu primordial", "divinite primordiale": "dieu primordial",
    "dragon ancestral": "dragon primordial", "dragon originel": "dragon primordial",
    "peches capitaux": "peche capital", "elfe noire": "elfe noir", "elfes noirs": "elfe noir", "elfe ailee": "elfe aile", "elfes ailes": "elfe aile", "elfes d eau": "elfe d eau", "nephilims": "nephilim", "elfe ordinaire": "elfe", "elfe des eaux": "elfe d eau", "elfe aquatique": "elfe d eau",
    "humain modifie": "humain genetiquement modifie", "humain genetique": "humain genetiquement modifie", "metamorphe humain": "metamorphe", "humain metamorphe": "metamorphe",
    "humain ent": "hybride humain ent", "hybride ent": "hybride humain ent", "demi ent": "hybride humain ent",
  },
  // Espèces des hommes-bêtes : un homme-bête dont la race cite l'un de ces animaux prend le profil de l'espèce
  ESPECES_BETES: {
    "jaguar": "jaguar", "panthere": "felin", "leopard": "felin", "lion": "felin", "lionne": "felin", "felin": "felin", "guepard": "felin", "lynx": "felin",
    "tigre": "tigre", "tigresse": "tigre", "ours": "ours", "loup": "loup", "louve": "loup",
    "cerf": "cerf", "biche": "cerf", "daim": "cerf", "cervide": "cerf", "renne": "cerf", "chat": "chat", "chatte": "chat",
  },

  /* Hiérarchie des races, lue par l'IA (dés, combats, PNJ) */
  HIERARCHIE: `Hiérarchie de puissance d'Aetheria (du plus fort au plus faible) :
1. Dragons primordiaux — sommet absolu dans les trois statistiques, non négociable.
2. Dieux (Fred, Bélial) — environ 10 points sous les dragons, polyvalence extrême.
3-4. Archanges et Péchés capitaux — même palier, environ 25 points sous les dragons ; les péchés ont des profils individuels variables.
5. Néphilims — à mi-chemin entre archanges et démons ordinaires, nettement au-dessus des anges et démons ordinaires, profil polyvalent.
6-7. Démons ordinaires (attaque et pression offensive) et anges ordinaires (soutien et protection) — même palier, profils distincts.
8. Vampires — un ou deux points sous anges et démons ; soutien très élevé (régénération, récupération, sang).
9. Oni — proches des démons, berserkers : force brute, attaque très élevée, soutien faible ; la rage ne les rend pas invulnérables.
10. Elfes — selon la branche : elfes ailés (attaque/défense, proches des anges et démons), elfes noirs (attaque/défense, martiaux), elfes d'eau (défense/soutien), elfes ordinaires (soutien : magie naturelle, soins).
11. Hommes-bêtes — profil défini par l'espèce animale (jaguar, tigre : attaque ; ours : défense ; loup : équilibré, meute ; cerf : vigilance, soutien ; chat domestique : modeste) ; ne jamais déduire la puissance du seul nom de l'animal.
12. Humains métamorphes et génétiquement modifiés — au-dessus des humains ordinaires, profil variable selon la forme ou les modifications.
13. Hybrides humains-Ents — puissance modeste mais soutien très élevé (protection, régénération, nature).
14. Humains ordinaires — plancher du système ; l'entraînement, l'équipement et la stratégie peuvent les rendre redoutables.
Règles : un soutien exceptionnel ne rend pas fort en attaque ou en défense ; aucune race n'est invulnérable, il reste toujours un contre-jeu ; l'expérience ne comble pas l'écart entre les grands paliers.`,

  /* Bonus d'expérience (par caractéristique, indépendamment) : +5 maximum */
  PALIERS: [
    ["Débutant", 0], ["Initié", 1], ["Entraîné", 2], ["Expérimenté", 3], ["Expert", 4], ["Maître", 5],
  ],

  TYPES: {
    attaque: {
      nom: "Attaque", icone: "⚔️",
      mots: [
        "attaqu", "combat", "guerri", "guerre", "epee", "lame", "arme", "hache", "lance", "arc ", "archer", "fleche",
        "frapp", "tuer", "tue ", "meurtr", "assassin", "chass", "predat", "destruct", "detrui", "aneanti", "ravag",
        "feu", "flamm", "brasier", "foudre", "eclair", "tempete", "explos", "rage", "fureur", "colere", "berserk",
        "carnage", "sang", "bourreau", "vengean", "chatiment", "punir", "offensi", "soldat", "chevalier", "mercenaire",
        "griffe", "croc", "venin", "poison", "dechir", "massacr", "conquer", "domin", "terreur", "mort", "faucheu",
      ],
    },
    defense: {
      nom: "Défense", icone: "🛡️",
      mots: [
        "defens", "defend", "bouclier", "armure", "cuirasse", "carapace", "ecaille", "protect", "proteg", "gardien",
        "garde", "rempart", "barriere", "muraille", "forteresse", "sentinelle", "veilleu", "paladin", "egide",
        "resist", "endurant", "endurance", "robuste", "invulnerab", "inebranlab", "impenetrab", "solide", "parer",
        "parade", "esquiv", "agile", "agilite", "vigilan", "prudent", "bastion", "abri", "sanctuaire", "repouss",
      ],
    },
    soutien: {
      nom: "Soutien", icone: "💚",
      mots: [
        "guerison", "guerir", "guerisseu", "soin", "soign", "medecin", "remede", "sante", "regener", "resurrect",
        "ressusc", "benedict", "beni", "purif", "sacre", "saint", "divin", "lumiere", "espoir", "aide", "aider",
        "soutien", "soutenir", "renfort", "inspir", "encourag", "harmonie", "paix", "compassion", "bienveill",
        "pretre", "pretresse", "druide", "barde", "chant", "priere", "apais", "reconfort", "miracle", "grace",
        "alchimi", "potion", "herbe", "vie ", "sauver", "salut",
      ],
    },
  },
};
