// @ts-nocheck
// =====================================================================
//  AETHERIA — assistant IA (fonction Supabase "aetheria-ia")
//  Lit les fiches du wiki et renvoie des analyses / réponses.
//  L'IA ne modifie JAMAIS les fiches : elle propose seulement.
//
//  Réglages (Supabase > Edge Functions > Secrets) :
//    IA_CLE          (obligatoire) la clé API de l'IA choisie
//    IA_FOURNISSEUR  gemini (par défaut) | openai | xai | claude
//    IA_MODELE       facultatif pour gemini, obligatoire pour les autres
//    IA_LIMITE_JOUR  nombre d'utilisations par membre et par jour (20 par défaut)
// =====================================================================

const URL_SB = Deno.env.get("SUPABASE_URL");
const ANON = Deno.env.get("SUPABASE_ANON_KEY");
const SERVICE = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
const FOURNISSEUR = (Deno.env.get("IA_FOURNISSEUR") || "gemini").toLowerCase().trim();
// on enlève espaces, retours à la ligne et caractères invisibles collés par erreur avec la clé
const nettoyerCle = (k) => String(k || "").replace(/[^\x21-\x7E]/g, "");
const CLE = nettoyerCle(Deno.env.get("IA_CLE"));
// Par défaut : Gemini Flash (version complète, gratuite). Plus rapide mais moins fin : IA_MODELE = gemini-flash-lite-latest
const MODELE = (Deno.env.get("IA_MODELE") || (FOURNISSEUR === "gemini" ? "gemini-flash-latest" : "")).trim();
// Modèles de secours si le modèle principal est surchargé (séparés par des virgules)
const SECOURS = (Deno.env.get("IA_MODELES_SECOURS") || (FOURNISSEUR === "gemini" ? "gemini-3.8-flash,gemini-flash-lite-latest" : ""))
  .split(",").map((x) => x.trim()).filter((x) => x && x !== MODELE);
const LIMITE_JOUR = parseInt(Deno.env.get("IA_LIMITE_JOUR") || "20", 10);
const MAX_CARACTERES = parseInt(Deno.env.get("IA_MAX_CARACTERES") || (FOURNISSEUR === "gemini" ? "500000" : "150000"), 10);

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const reponse = (corps, statut = 200) =>
  new Response(JSON.stringify(corps), { status: statut, headers: { ...CORS, "Content-Type": "application/json" } });

class ErreurIA extends Error {
  constructor(message, statut = 400) { super(message); this.statut = statut; }
}

/* ---------- Accès à la base (clé serveur) ---------- */
async function db(chemin, options = {}) {
  const r = await fetch(`${URL_SB}/rest/v1/${chemin}`, {
    ...options,
    headers: { apikey: SERVICE, Authorization: `Bearer ${SERVICE}`, "Content-Type": "application/json", ...(options.headers || {}) },
  });
  const texte = await r.text();
  if (!r.ok) throw new ErreurIA("Base de données : " + texte.slice(0, 300), 500);
  return texte ? JSON.parse(texte) : null;
}

async function utilisateur(req) {
  const jeton = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
  if (!jeton) throw new ErreurIA("Tu dois être connecté.", 401);
  const r = await fetch(`${URL_SB}/auth/v1/user`, { headers: { apikey: ANON, Authorization: `Bearer ${jeton}` } });
  if (!r.ok) throw new ErreurIA("Session expirée : reconnecte-toi.", 401);
  const u = await r.json();
  const p = await db(`profils?id=eq.${u.id}&select=id,pseudo,role`);
  if (!p || !p[0] || !["admin", "membre"].includes(p[0].role)) throw new ErreurIA("Ton compte n'a pas accès à l'assistant.", 403);
  return p[0];
}

// Vérifie la limite du jour ; renvoie une fonction qui compte l'utilisation (appelée seulement si l'IA a répondu)
async function verifierLimite(profil) {
  const jour = new Date().toISOString().slice(0, 10);
  const lignes = await db(`ia_usage?user_id=eq.${profil.id}&jour=eq.${jour}&select=nb`);
  const nb = lignes && lignes[0] ? lignes[0].nb : 0;
  const limite = profil.role === "admin" ? Math.max(LIMITE_JOUR * 5, 100) : LIMITE_JOUR;
  if (nb >= limite) throw new ErreurIA(`Limite atteinte : ${limite} utilisations de l'IA par jour. Réessaie demain.`, 429);
  return async () => {
    await db("ia_usage?on_conflict=user_id,jour", {
      method: "POST",
      headers: { Prefer: "resolution=merge-duplicates" },
      body: JSON.stringify({ user_id: profil.id, jour, nb: nb + 1 }),
    });
    return limite - nb - 1;
  };
}

/* ---------- Mise en forme des fiches pour l'IA ---------- */
const NOMS_CAT = {
  personnages: "Personnage", monde: "Lieu / Monde", peuples: "Peuple / Race", bestiaire: "Créature", magie: "Magie",
  factions: "Faction", divinites: "Divinité / Croyance", objets: "Objet", histoire: "Événement historique",
  chroniques: "Chronique de partie", regles: "Règle du RP",
};
const nettoyer = (t) =>
  String(t || "")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "[image]")
    .replace(/\[(rouge|orange|jaune|vert|bleu|violet|rose|or|gris|blanc|noir)\]([\s\S]*?)\[\/\1\]/g, "$2")
    .replace(/data:[^)\s]+/g, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

function ficheTexte(f, complet, maxTexte = 20000) {
  const infos = (f.infos || []).filter((i) => i && i.valeur).map((i) => `${i.cle} : ${i.valeur}`).join(" ; ");
  let t = `### ${f.titre}  [${NOMS_CAT[f.categorie] || f.categorie}]`;
  if (f.annee !== null && f.annee !== undefined) t += `\nAnnée : ${f.annee}`;
  if (f.resume) t += `\nRésumé : ${nettoyer(f.resume)}`;
  if (infos) t += `\nInfos : ${nettoyer(infos)}`;
  if (complet && f.contenu) {
    const c = nettoyer(f.contenu);
    t += `\nTexte :\n${c.length > maxTexte ? c.slice(0, maxTexte) + " […]" : c}`;
  }
  return t;
}

function contexteWiki(fiches, moments, { cibleId = null } = {}) {
  // 1) on essaie de tout mettre en entier ; 2) si c'est trop long, on raccourcit les textes
  const autres = fiches.filter((f) => f.id !== cibleId);
  for (const maxTexte of [20000, 6000, 2000, 600, 0]) {
    const blocs = autres.map((f) => ficheTexte(f, maxTexte > 0, maxTexte));
    let t = `# Le wiki d'Aetheria (${fiches.length} fiches)\n\n` + blocs.join("\n\n");
    if (moments.length) {
      const titre = new Map(fiches.map((f) => [f.id, f.titre]));
      t += "\n\n# Moments marquants\n" + moments.slice(0, 300).map((m) =>
        `- ${m.quand ? m.quand + " : " : ""}${nettoyer(m.texte)} (fiches : ${(m.fiches || []).map((id) => titre.get(id)).filter(Boolean).join(", ")})`).join("\n");
    }
    if (t.length <= MAX_CARACTERES || maxTexte === 0) return t.slice(0, MAX_CARACTERES);
  }
}

const SYSTEME = `Tu es l'archiviste d'Aetheria, un univers de jeu de rôle écrit à plusieurs joueurs. Tu les aides à garder un lore cohérent et à l'enrichir.
Règles :
- Tu ne modifies rien : tu signales et tu proposes. Les joueurs décident.
- Base-toi uniquement sur les fiches fournies. Si une information manque, dis-le au lieu de l'inventer. Quand tu proposes une idée nouvelle, présente-la clairement comme une suggestion.
- Cite toujours les fiches avec leur titre exact entre doubles crochets, par exemple [[Raphaël]].
- Réponds en français, de façon concise et concrète, avec des listes à puces.
- Mise en forme autorisée uniquement : "## " pour les titres de partie, "- " pour les listes, **gras**. Pas de tableau, pas de HTML.
- Sois bienveillant : ce sont des créations de joueurs passionnés.`;

const CONSIGNE_FICHE = (f) => `Analyse la fiche « ${f.titre} » (${NOMS_CAT[f.categorie] || f.categorie}) ci-dessous, en la comparant avec le reste du wiki.
Réponds avec exactement ces quatre parties, dans cet ordre (écris « Rien à signaler. » si une partie est vide) :
## Incohérences
(contradictions dans la fiche elle-même ou avec d'autres fiches : dates, âges, races, lieux, liens familiaux, pouvoirs, chronologie…)
## Suggestions
(idées pour enrichir la fiche, cohérentes avec le monde)
## Petites corrections
(orthographe, formulations, cases d'infos vides ou mal remplies)
## Questions à creuser
(points flous que le joueur pourrait préciser)`;

const CONSIGNE_GLOBALE = `Analyse l'ensemble du wiki d'Aetheria.
Réponds avec exactement ces quatre parties, dans cet ordre (écris « Rien à signaler. » si une partie est vide) :
## Incohérences entre fiches
(chaque point cite les fiches concernées)
## Fiches à créer ou à compléter
(personnages, lieux, races, événements mentionnés mais sans fiche, ou fiches trop vides)
## Idées pour le monde
(pistes d'intrigues ou de liens entre fiches existantes)
## Petites corrections
(format : [[Fiche]] : correction)`;

const CONSIGNE_DES = (max, titres, reperes, deja, paliers, uniques) => `Tu évalues des personnages pour le système de dés d'Aetheria (document « Dés • Bonus raciaux • Expérience »).

FORMULE : résultat d'une caractéristique = 1d15 + BONUS RACIAL + BONUS D'EXPÉRIENCE. Les trois caractéristiques sont calculées séparément :
- attaque (ATT) : force physique, puissance magique offensive, maîtrise des armes, techniques d'attaque, vitesse d'exécution offensive, précision, capacité de pénétration
- defense (DEF) : résistance physique et magique, réflexes défensifs, esquive, endurance, armures, barrières, protection, régénération
- soutien : soins, protection des alliés, renforcement, affaiblissement des adversaires, contrôle, assistance énergétique, enchantements, dissipation, coordination
La vitesse n'est pas une caractéristique : elle compte en ATT quand elle sert à attaquer, en DEF quand elle sert à esquiver ou réagir, en SOUTIEN quand elle sert à rejoindre ou secourir un allié.

1) BONUS RACIAL — choisis la race EXACTE du personnage dans cette liste (attaque/défense/soutien) :
${reperes}
- « démon lié à un péché » si la fiche lie le démon à un péché (colère, orgueil, avarice, envie, luxure, gourmandise, paresse) ; « ange lié à une vertu » si l'ange est lié à une vertu (justice, courage, sagesse, tempérance, charité, espérance, foi).
- Lucifer est traité comme « archange dechu » (ange déchu), JAMAIS comme célesto-démoniaque.
- Cas uniques sans bonus racial générique : ${uniques}. Juthi est l'unique hybride célesto-démoniaque : donne "race":"celesto demoniaque" et évalue SES valeurs individuellement dans "base" d'après sa fiche (elles ne servent de référence pour personne d'autre).
- Race absente de la liste : donne "race":"autre" et propose un bonus racial cohérent dans "base", en la comparant aux races connues et à sa fiche de race dans le wiki.

2) BONUS D'EXPÉRIENCE (0 à ${max} maximum, chaque caractéristique SÉPARÉMENT), selon la maîtrise réelle :
${paliers}
- Un personnage peut être Maître en attaque mais seulement Entraîné en défense.
- AUCUN bonus automatique en fonction de l'âge ou du sexe. Seule la maîtrise réelle décrite dans la fiche compte (entraînement, expérience, capacités, spécialités).
- L'expérience améliore la maîtrise DANS LES LIMITES de la nature et du rang racial : elle ne comble pas l'écart entre les grands paliers de puissance (un humain très expérimenté reste un humain face à un dieu primordial).
- Une victoire possible grâce à une stratégie, un artefact, des alliés ou des circonstances ne change pas les bonus.
- Les exceptions individuelles doivent être justifiées par la fiche et ne deviennent jamais des règles pour toute la race.
- COMPARE avec tous les autres personnages du wiki pour rester cohérent : à maîtrise décrite égale, bonus d'expérience égal. Ne donne pas mécaniquement le même bonus à tout le monde.${deja ? `
- Bonus TOTAUX déjà attribués aux autres personnages (attaque/défense/soutien) — reste cohérent avec eux :
${deja}` : ""}

Une raison = une phrase courte en français qui cite ce qui, dans la fiche, justifie le niveau de maîtrise choisi.
Personnages à évaluer : ${titres.map((t) => "« " + t + " »").join(", ")}.
Réponds UNIQUEMENT avec du JSON valide, sans texte autour, sous cette forme :
[{"titre":"…","race":"clé exacte de la liste, celesto demoniaque ou autre","base":{"attaque":0,"defense":0,"soutien":0},"individuel":{"attaque":0,"defense":0,"soutien":0},"palier":{"attaque":"Débutant","defense":"…","soutien":"…"},"raisons":{"attaque":"…","defense":"…","soutien":"…"},"note":"point de vigilance éventuel (info manquante dans la fiche…) ou vide"}]`;

// Repères de puissance par race envoyés par le site (mots-des.js)
function texteReperes(r) {
  if (!r || typeof r !== "object") return "- humain : 0/0/0 (aucun autre repère fourni)";
  return Object.entries(r).slice(0, 120)
    .filter(([, v]) => Array.isArray(v) && v.length === 3)
    .map(([nom, v]) => `- ${String(nom).slice(0, 40)} : ${v.map((x) => Math.max(0, Math.min(100, parseInt(x, 10) || 0))).join("/")}`)
    .join("\n");
}

function textePaliers(p, max) {
  const l = Array.isArray(p) && p.length ? p : [["Débutant", 0], ["Initié", 1], ["Entraîné", 2], ["Expérimenté", 3], ["Expert", 4], ["Maître", 5]];
  return l.slice(0, 20).map(([nom, v], i) => {
    const fin = l[i + 1] ? l[i + 1][1] - 1 : max;
    return `- ${String(nom).slice(0, 40)} : +${v}${fin > v ? " à +" + fin : ""}`;
  }).join("\n");
}
function cleRaceServeur(t) { return String(t || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[-_'’]/g, " ").replace(/\s+/g, " ").trim(); }

function texteDeja(d, cibles) {
  if (!Array.isArray(d)) return "";
  const exclus = new Set(cibles.map((c) => c.titre));
  return d.filter((x) => x && x.titre && !exclus.has(x.titre)).slice(0, 300)
    .map((x) => `- ${String(x.titre).slice(0, 60)} : ${[x.attaque, x.defense, x.soutien].map((n) => Math.max(0, Math.min(100, parseInt(n, 10) || 0))).join("/")}`)
    .join("\n");
}

const CONSIGNE_SCENARIO = (mission, rang, desc, equipe) => `Tu es le maître du jeu de la guilde d'Aetheria. Les joueurs viennent de tirer une mission au hasard.
Mission : « ${mission} »
Difficulté : rang ${rang}${desc ? " — " + desc : ""}
Échelle de la guilde, du plus facile au plus difficile : E, D, C, B, A, S, SS.
${equipe.length ? "Équipe envoyée en mission : " + equipe.map((n) => "[[" + n + "]]").join(", ") + "." : "L'équipe n'est pas encore connue."}

Imagine un scénario de mission prêt à jouer, cohérent avec le wiki (réutilise ses lieux, factions, créatures du bestiaire, peuples, divinités et personnages quand c'est pertinent, et cite-les entre [[doubles crochets]]). Si le wiki ne fournit pas ce qu'il faut, invente des éléments nouveaux mais signale-les comme « à créer ».
Dose le danger selon le rang : plus le rang est élevé, plus les adversaires sont puissants, nombreux ou rusés, et plus les conséquences d'un échec sont graves. Si l'équipe est connue, tiens compte de ses forces et faiblesses décrites dans les fiches, sans rendre la mission impossible ni trop facile pour elle.

Réponds avec exactement ces parties :
## Le contrat
(qui confie la mission, ce qui est demandé officiellement, la récompense proposée selon le rang)
## Ce qui se passe vraiment
(la vérité cachée derrière la mission)
## Lieux
## Adversaires et obstacles
(avec leur niveau de danger)
## Déroulé possible
(3 à 5 étapes clés)
## Rebondissement
## Pistes pour le maître du jeu
(choix moraux, liens avec l'histoire des personnages, suites possibles)
Reste concret et évocateur, sans pavés : des listes courtes.`;

const CONSIGNE_CREER = (c, nomsPris) => {
  const v = (x) => (x && String(x).trim() ? String(x).trim().slice(0, 300) : "au choix (invente ce qui est le plus cohérent avec le wiki)");
  return `Crée la fiche d'un NOUVEAU personnage pour le wiki d'Aetheria, à partir des choix du joueur :
- Race : ${v(c.race)}
- Rôle dans l'histoire : ${v(c.role)}
- Lieu de vie (royaume, ville, région) : ${v(c.lieu)}
- Rang social ou métier : ${v(c.rang)}
- Magie : ${v(c.magie)}
- Faction : ${v(c.faction)}
- Nom imposé : ${v(c.nom)}
- Âge : ${v(c.age)}
- Genre : ${v(c.genre)}
- Idées du joueur : ${v(c.idees)}

Règles :
- RESPECTE strictement chaque choix du joueur. Pour ce qui est « au choix », décide toi-même de façon cohérente avec le wiki.
- Le personnage doit s'intégrer au monde existant SANS rien contredire : réutilise les lieux, factions, peuples, divinités, magies et personnages des fiches quand c'est pertinent, et cite-les entre [[doubles crochets]] avec leur titre exact.
- Respecte ce que le wiki dit de sa race (durée de vie, apparence, capacités, coutumes). Si la race n'a pas de fiche, reste plausible.
- Si un rôle royal ou noble est choisi, vérifie qui règne déjà dans ce lieu d'après le wiki et place le personnage sans créer de contradiction (héritier, cadet, prétendant, souverain d'un autre territoire…).
- « Magie : selon sa race » = décide d'après les capacités de la race. « Aucune magie » = aucun pouvoir magique.
- N'utilise PAS un nom déjà pris : ${nomsPris || "(aucun)"}.
- Ne te contente pas de clichés : donne-lui une vraie personnalité, des contradictions, un objectif, un secret.
- Ne donne pas de chiffres de dés ni de bonus.

Réponds UNIQUEMENT avec du JSON valide, sans texte autour :
{"titre":"Nom du personnage","resume":"une phrase d'accroche (moins de 250 caractères)",
"infos":{"Race / Peuple":"…","Âge":"…","Rôle / Classe":"…","Affiliation":"…","Statut":"Vivant","Lieu d'origine":"…"},
"contenu":"le texte de la fiche en Markdown, avec ces parties : ## Apparence, ## Personnalité, ## Histoire, ## Capacités, ## Relations, ## Objectifs et secrets. Utilise des \\n pour les retours à la ligne. 350 à 700 mots."}`;
};

const CONSIGNE_CORRIGER = (titre, avis) => `Corrige la fiche « ${titre} » ci-dessous.
${avis ? "Voici le dernier avis de l'archiviste sur cette fiche, à prendre en compte :\n" + avis + "\n" : ""}
Ce que tu dois corriger :
- les INCOHÉRENCES avec le reste du wiki (dates, âges, races, lieux, liens familiaux, titres, chronologie) et à l'intérieur de la fiche ;
- l'orthographe, la grammaire, la ponctuation, les répétitions maladroites ;
- les cases d'infos vides ou fausses quand la bonne information figure dans le texte ou dans le wiki.

Ce que tu ne dois PAS faire :
- changer le style, la voix, le ton ou la longueur de la fiche : c'est l'œuvre du joueur, corrige sans réécrire ;
- inventer de nouveaux événements, pouvoirs ou personnages ; supprimer des passages (sauf une contradiction évidente) ;
- toucher aux liens [[…]], aux balises de couleur comme [rouge]…[/rouge], aux images ![](…) et aux titres ## : garde-les exactement à leur place ;
- changer le titre de la fiche.
Quand une incohérence ne peut pas être corrigée sans choisir entre deux versions de l'histoire, NE la corrige PAS : signale-la dans "a_verifier".

Réponds UNIQUEMENT avec du JSON valide, sans texte autour :
{"resume":"…","infos":{"Nom de la case":"valeur", …},"contenu":"le texte complet corrigé en Markdown (\\n pour les retours à la ligne)",
"changements":["une phrase par correction faite, ex : Âge corrigé de 30 à 300 ans pour correspondre à la chronologie"],
"a_verifier":["incohérences laissées telles quelles, que le joueur doit trancher"]}
S'il n'y a rien à corriger, renvoie le texte inchangé et "changements":[].`;

const CONSIGNE_ROUES = (titre, existantes) => `Lis la fiche « ${titre} » et décide si ses pouvoirs, sa magie ou ses objets reposent sur un TIRAGE AU SORT ou sur le HASARD : un jeu de cartes, des dés, une roulette, des runes ou des sorts piochés au hasard, des transformations aléatoires, une malédiction qui frappe au hasard, des effets qui changent à chaque utilisation, etc.
- Si c'est le cas, crée une ou plusieurs ROUES qui reproduisent EXACTEMENT ce tirage tel que la fiche le décrit (ex : un jeu de 54 cartes = 54 cases, une par carte, avec l'effet de chaque carte selon sa famille et sa valeur ; respecte les noms, familles, effets et règles de la fiche). Pour l'effet de chaque case, deux cas :
  1. la fiche explique l'effet (de la case précise, ou par une règle générale comme « plus la carte est haute, plus l'effet est fort ») → reprends-le fidèlement, avec ses mots, et applique la règle à chaque case ;
  2. la fiche NE l'explique PAS → c'est à toi de DÉFINIR un effet précis et crédible, déduit de la fiche : sa magie, son style de combat, sa personnalité, ses limites, sa race, son niveau. L'effet doit rester cohérent avec ce que le personnage sait faire et avec sa puissance (ne le rends ni plus fort ni plus faible que la fiche) ; ne lui donne pas de pouvoir qui contredit la fiche.
- Si rien dans la fiche ne repose sur le hasard, ne crée AUCUNE roue : renvoie "roues":[] et explique pourquoi en une phrase.
${existantes ? "Roues déjà enregistrées pour ce personnage (ne les refais pas, propose seulement ce qui manque) : " + existantes + "\n" : ""}
Chaque case : "nom" très court (20 caractères max, ex : "Roi ♥", "Joker noir"), "effet", "poids" (1 = normal ; mets plus pour une case plus fréquente, ex : 2 ou 3, et garde 1 pour les cas rares si les autres sont plus fréquentes). Entre 2 et 200 cases par roue.
L'"effet" est le plus important : c'est le SEUL texte que le joueur lira quand la case tombe, il doit donc se suffire à lui-même. Écris en 1 à 3 phrases ce qui se passe CONCRÈTEMENT en RP :
- ce que fait le pouvoir (attaque, bouclier, soin, illusion, transformation…), sa forme visible, sa cible (lui, un allié, un ennemi, une zone) ;
- sa force (en reprenant les termes et les paliers de la fiche), sa durée ou sa portée si la fiche en parle, et son prix ou son inconvénient s'il y en a ;
- reprends les noms de techniques, les règles et les exemples EXACTS de la fiche quand ils existent.
INTERDIT : un effet vague ou générique comme « Effet offensif de puissance 5 », « Soutien moyen » ou « Distorsion ». Chaque case doit être différente et compréhensible sans relire la fiche.
Quand la fiche range les cases dans des familles ou des catégories (ex : « Distorsion », « Protection », un élément, une école de magie), N'ÉCRIS JAMAIS le nom de la famille seul : dis ce que fait CONCRÈTEMENT cette carte-là. Remplace aussi les mots flous (« beaucoup », « fort », « puissant », « moyen ») par ce qu'on voit et ce que ça change dans le combat ou la scène.
Exemple de MAUVAIS effet : « Distorsion, utilise beaucoup de magie. »
Exemple de BON effet : « Distorsion : il tord l'espace autour d'un ennemi pendant trois échanges ; ses coups sont déviés et frappent à côté. Le Joker perd l'usage de sa main gauche le temps du sort. »
Réponds UNIQUEMENT avec du JSON valide, sans texte autour :
{"roues":[{"nom":"Nom de la roue (ex : Jeu de 54 cartes)","description":"à quoi elle sert et quand la tourner, règles particulières (ex : une carte tirée est défaussée jusqu'au mélange)","elements":[{"nom":"As ♠","effet":"…","poids":1}]}],
"explication":"une ou deux phrases sur pourquoi ces roues (ou pourquoi aucune), en précisant quels effets viennent de la fiche et lesquels tu as dû définir toi-même"}`;

const RPG_TYPES = ["degats", "soin", "bouclier", "provocation", "etourdir", "renfort", "affaiblir"];
const RPG_ELEMENTS = ["sang", "feu", "glace", "foudre", "lumiere", "ombre", "nature", "poison", "eau", "vent", "terre", "arcane", "physique"];
const RPG_CIBLES = ["ennemi", "tous_ennemis", "allie", "tous_allies", "soi"];
const CONSIGNE_RPG = (titres) => `Tu prépares un MINI-JEU de combat en équipe (5 contre 5, tour par tour, sans déplacement), façon RPG gacha. Pour CHAQUE personnage ci-dessus (${titres.join(", ")}), crée son rôle et ses compétences DE JEU.
Ces compétences servent UNIQUEMENT au jeu : elles s'inspirent de la fiche (pouvoirs, magie, armes, style de combat, personnalité, race) mais ce sont des compétences de jeu, simples et lisibles. Si la fiche ne décrit pas de techniques, invente-en qui collent au personnage.
- "role" : "defenseur" (encaisse et protège l'équipe, en première ligne), "attaquant" (fait les dégâts) ou "soutien" (soigne, protège, renforce). Choisis selon ce que le personnage fait le mieux.
- exactement 4 "competences". La PREMIÈRE est l'attaque de base (type "degats", cible "ennemi", puissance 1, recharge 0) ; un soutien peut à la place avoir une petite "soin" de base (cible "allie", puissance 1, recharge 0). Les 3 autres sont des compétences spéciales.
Chaque compétence : {"nom": court et stylé (30 caractères max), "element": l'élément visuel de l'effet, un parmi ${RPG_ELEMENTS.join(", ")} (ex : une attaque de sang d'un vampire = "sang", une épée = "physique"), "portee": "melee" (il va frapper au contact) ou "distance" (projectile, sort), "type": un parmi ${RPG_TYPES.join(", ")}, "cible": un parmi ${RPG_CIBLES.join(", ")}, "puissance": 1 (faible), 2 (moyenne) ou 3 (forte), "recharge": nombre de tours d'attente avant de la réutiliser (0 à 4 ; plus la compétence est forte, plus la recharge est longue), "description": une phrase d'ambiance qui décrit l'action}.
Signification des types : degats = inflige des dégâts ; soin = rend des points de vie ; bouclier = absorbe les prochains dégâts ; provocation = le lanceur attire toutes les attaques sur lui pendant 2 tours ; etourdir = dégâts légers + chance d'empêcher la cible de jouer son prochain tour ; renfort = augmente les dégâts des alliés pendant 2 tours ; affaiblir = réduit les dégâts de la cible pendant 2 tours.
Garde l'équilibre : un défenseur a surtout provocation/bouclier, un attaquant surtout des dégâts, un soutien surtout soin/bouclier/renfort. Les dégâts sur "tous_ennemis" doivent avoir une recharge d'au moins 2.
Réponds UNIQUEMENT avec un tableau JSON valide, un objet par personnage, sans texte autour :
[{"titre":"Nom exact du personnage","role":"attaquant","competences":[{"nom":"…","element":"physique","portee":"melee","type":"degats","cible":"ennemi","puissance":1,"recharge":0,"description":"…"}]}]`;
function nettoyerCompetences(liste, role) {
  const borne = (n, a, b, d) => Math.max(a, Math.min(b, Number.isFinite(Number(n)) ? Math.round(Number(n)) : d));
  const out = (Array.isArray(liste) ? liste : []).slice(0, 4).map((c) => {
    const type = RPG_TYPES.includes(c && c.type) ? c.type : "degats";
    let cible = RPG_CIBLES.includes(c && c.cible) ? c.cible : (["soin", "bouclier", "renfort"].includes(type) ? "allie" : type === "provocation" ? "soi" : "ennemi");
    if (["degats", "etourdir", "affaiblir"].includes(type) && !["ennemi", "tous_ennemis"].includes(cible)) cible = "ennemi";
    if (["soin", "bouclier", "renfort"].includes(type) && !["allie", "tous_allies", "soi"].includes(cible)) cible = "allie";
    if (type === "provocation") cible = "soi";
    const puissance = borne(c && c.puissance, 1, 3, 1);
    let recharge = borne(c && c.recharge, 0, 4, puissance);
    if (cible.startsWith("tous") && recharge < 2) recharge = 2;
    const el = String(c && c.element || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
    return { nom: String(c && c.nom || "Coup").trim().slice(0, 30) || "Coup", type, cible, puissance, recharge, description: String(c && c.description || "").slice(0, 200),
      ...(RPG_ELEMENTS.includes(el) ? { element: el } : {}), ...(c && ["melee", "distance"].includes(c.portee) ? { portee: c.portee } : {}) };
  });
  const base = role === "soutien" && out[0] && out[0].type === "soin" ? { type: "soin", cible: "allie" } : { type: "degats", cible: "ennemi" };
  if (!out.length) out.push({ nom: "Attaque", description: "", ...base, puissance: 1, recharge: 0 });
  else Object.assign(out[0], out[0].type === "soin" && role === "soutien" ? { cible: "allie" } : { type: "degats", cible: "ennemi" }, { puissance: 1, recharge: 0 });
  while (out.length < 4) out.push({ nom: ["Frappe vive", "Garde", "Second souffle"][out.length - 1] || "Coup", type: ["degats", "bouclier", "soin"][out.length - 1] || "degats", cible: ["ennemi", "soi", "soi"][out.length - 1] || "ennemi", puissance: 2, recharge: 2, description: "" });
  out.slice(1).forEach((c) => { if (c.recharge < 1) c.recharge = 1; });
  return out;
}

const CONSIGNE_APPARENCE = (titre, avecImage) => `${avecImage ? "Regarde l'IMAGE du personnage « " + titre + " » (et lis sa fiche)" : "Lis la fiche du personnage « " + titre + " »"} et décris son APPARENCE pour le dessiner en petit combattant 2D vu de profil, dans un jeu de combat.
Réponds UNIQUEMENT avec un objet JSON valide, sans texte autour. Couleurs en hexadécimal "#rrggbb". Mets seulement les champs utiles (n'invente pas d'ailes, cornes, etc. absentes) :
{"femme":true/false,"peau":"#…","cheveux":"#…","longueur":0 (rasé/très court) à 3 (très long),"coiffure":"lisse"|"ebouriffe"|"chignon","boucle":true si bouclés,"meche":"#…" (mèche d'une autre couleur),"meche2":"#…","yeux":"#…","yeux2":"#…" (si yeux vairons),"yeuxBrillants":true si les yeux luisent,
"barbe":"#…","barbeCourte":true,"monocle":true,"levres":"#…" (rouge à lèvres foncé),"maquillage":true,"crocs":true,"marques":"#…" (tatouages/marques sur le visage),"losange":"#…" (maquillage de bouffon),
"oreilles":"pointues"|"nageoire","chat":true (oreilles de chat),"cornes":"oni"|"belier","couleurCornes":"#…","couronne":"#…","gemme":"#…","aureole":true,"bouffon":["#…","#…"] (chapeau de bouffon),"lunettes":true (lunettes d'aviateur sur le front),
"ailes":"plumes"|"chauve","ailesNb":2 ou 6,"couleurAiles":"#…","couleurAiles2":"#…" (si les 2 ailes sont différentes),"veinesAiles":"#…","queue":"#…",
"haut":"#…" (vêtement du torse),"torseNu":true,"tatouage":"#…","armure":"#…","damier":"#…","jabot":true,"chaines":"#…","collier":"#…","fourrure":"#…","manteau":"#…" (long manteau/cape ouverte),"manteauLong":true,"doublure":"#…" (bordure dorée/argentée…),"col":true,"manches":"#…","brasNus":true,"gants":"#…",
"robe":"#…" (robe/jupe longue),"robeMotif":"#…","pantalon":"#…","bottes":"#…","bottesHautes":true,"jambieres":"#…","ceinture":"#…",
"arme":"epee"|"epee_sang"|"epee_noire"|"faux"|"lance"|"trident"|"baton"|"canne"|"livre"|"cartes"|"griffes" (ou rien),"mainMagique":true si la magie sort de ses mains,"aura":"#…" (couleur de sa magie),"carrure":0 (fin) à 2 (massif),"taille":0.9 à 1.15,
"finish":"nom court et stylé de son coup de grâce (25 caractères max), d'après sa magie"}`;
const CHAMPS_APPARENCE = ["femme", "peau", "cheveux", "longueur", "coiffure", "boucle", "meche", "meche2", "mecheDevant", "yeux", "yeux2", "yeuxBrillants", "barbe", "barbeCourte", "monocle", "levres", "maquillage", "crocs", "marques", "losange", "oreilles", "chat", "chatInterieur", "cornes", "couleurCornes", "couronne", "gemme", "aureole", "bouffon", "lunettes", "ailes", "ailesNb", "couleurAiles", "couleurAiles2", "veinesAiles", "queue", "haut", "torseNu", "tatouage", "armure", "damier", "jabot", "chaines", "collier", "fourrure", "manteau", "manteauLong", "doublure", "col", "manches", "brasNus", "gants", "robe", "robeMotif", "pantalon", "bottes", "bottesHautes", "jambieres", "ceinture", "arme", "mainMagique", "aura", "carrure", "taille"];
function nettoyerApparence(o) {
  const a = {}, coul = (v) => (typeof v === "string" && /^#[0-9a-f]{6}$/i.test(v.trim()) ? v.trim().toLowerCase() : null);
  for (const k of CHAMPS_APPARENCE) {
    const v = o && o[k];
    if (v === undefined || v === null || v === false || v === "") continue;
    if (k === "bouffon") { if (Array.isArray(v) && v.length >= 2 && coul(v[0]) && coul(v[1])) a.bouffon = [coul(v[0]), coul(v[1])]; continue; }
    if (["longueur", "ailesNb", "carrure", "taille"].includes(k)) { const n = Number(v); if (Number.isFinite(n)) a[k] = k === "longueur" ? Math.max(0, Math.min(3, Math.round(n))) : k === "ailesNb" ? (n >= 4 ? 6 : 2) : k === "carrure" ? Math.max(0, Math.min(2, n)) : Math.max(0.85, Math.min(1.2, n)); continue; }
    if (v === true) { a[k] = true; continue; }
    const c = coul(v);
    if (c) { a[k] = c; continue; }
    const choix = { coiffure: ["lisse", "ebouriffe", "chignon"], oreilles: ["pointues", "nageoire"], cornes: ["oni", "belier"], ailes: ["plumes", "chauve"], arme: ["epee", "epee_sang", "epee_noire", "faux", "lance", "trident", "baton", "canne", "livre", "cartes", "griffes"] }[k];
    if (choix && choix.includes(String(v))) a[k] = String(v);
  }
  return a;
}

// Récupère le JSON dans la réponse de l'IA (même entouré de texte ou de ```)
function extraireJSON(t) {
  const m = String(t).match(/```(?:json)?\s*([\s\S]*?)```/);
  const x = m ? m[1] : String(t);
  const i = [x.indexOf("["), x.indexOf("{")].filter((k) => k >= 0).sort((a, b) => a - b)[0];
  const j = Math.max(x.lastIndexOf("]"), x.lastIndexOf("}"));
  if (i === undefined || j < i) throw new ErreurIA("L'IA n'a pas renvoyé de proposition lisible. Réessaie.", 502);
  try { return JSON.parse(x.slice(i, j + 1)); }
  catch (e) { throw new ErreurIA("L'IA n'a pas renvoyé de proposition lisible. Réessaie.", 502); }
}

/* ---------- Appel de l'IA ---------- */
// Coupe un appel trop long
async function fetchLimite(url, options, ms) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), ms);
  try { return await fetch(url, { ...options, signal: ctrl.signal }); }
  catch (e) { if (e.name === "AbortError") throw Object.assign(new ErreurIA("trop lent", 504), { code: 504 }); throw e; }
  finally { clearTimeout(t); }
}


// IA de secours d'une autre marque (facultatif) : IA_SECOURS_FOURNISSEUR, IA_SECOURS_CLE, IA_SECOURS_MODELE
const SECOURS_F = (Deno.env.get("IA_SECOURS_FOURNISSEUR") || "").toLowerCase().trim();
const SECOURS_CLE = nettoyerCle(Deno.env.get("IA_SECOURS_CLE"));
// modèle par défaut si IA_SECOURS_MODELE n'est pas rempli
const SECOURS_MODELE = (Deno.env.get("IA_SECOURS_MODELE") || ({ gemini: "gemini-flash-latest", claude: "claude-sonnet-5-5", anthropic: "claude-sonnet-5-5", xai: "grok-4.3", grok: "grok-4.3" }[SECOURS_F] || "")).trim();
const BUDGET_TOTAL = 110000;   // la fonction Supabase est coupée vers 150 s : on garde de la marge
const BUDGET_ESSAI = 40000;    // un modèle qui ne répond pas en 40 s est abandonné

// ne jamais afficher une clé dans un message d'erreur
function masquerCles(t) {
  let x = String(t || "");
  for (const k of [CLE, SECOURS_CLE]) if (k && k.length > 8) x = x.split(k).join("***");
  return x.replace(/\b(sk-[A-Za-z0-9_\-]{6})[A-Za-z0-9_\-]+/g, "$1***").replace(/\bAIza[0-9A-Za-z_\-]{10,}/g, "AIza***").replace(/\bxai-[A-Za-z0-9]{6,}/g, "xai-***").replace(/\bsk-ant-[A-Za-z0-9_\-]{4,}/g, "sk-ant-***").replace(/Bearer\s+\S+/g, "Bearer ***");
}
async function appelerIA(systeme, messages) {
  if (!CLE) throw new ErreurIA("L'IA n'est pas encore configurée : il manque le secret IA_CLE dans Supabase.", 500);
  if (!MODELE) throw new ErreurIA(`Il manque le secret IA_MODELE pour le fournisseur « ${FOURNISSEUR} ».`, 500);
  // Ordre : modèle principal → IA de secours (autre marque) → autres modèles de la marque principale
  const essais = [{ f: FOURNISSEUR, cle: CLE, m: MODELE }];
  if (SECOURS_F && SECOURS_CLE && SECOURS_MODELE) essais.push({ f: SECOURS_F, cle: SECOURS_CLE, m: SECOURS_MODELE });
  for (const m of SECOURS) essais.push({ f: FOURNISSEUR, cle: CLE, m });
  const debut = Date.now();
  const echecs = [];
  for (const e of essais) {
    const reste = BUDGET_TOTAL - (Date.now() - debut);
    if (reste < 8000) break;
    try {
      return { texte: await appelerModele(e.f, e.cle, e.m, systeme, messages, Math.min(BUDGET_ESSAI, reste)), modele: `${e.f}/${e.m}` };
    } catch (err) {
      // quelle que soit l'erreur (surcharge, lenteur, modèle retiré, clé refusée…) on passe au suivant
      const raison = err.code === 504 ? "trop lent" : err.message.replace(/^L'IA \([^)]*\) a refusé la demande : /, "");
      echecs.push(`${e.m} : ${raison.slice(0, 160)}`);
      console.warn(masquerCles(`${e.f}/${e.m} : ${err.message}`));
    }
  }
  const surcharge = echecs.every((x) => /trop lent|high demand|overload|unavailable|exhausted|try again|429|503/i.test(x));
  throw new ErreurIA((surcharge ? "L'IA est surchargée en ce moment. Réessaie dans quelques minutes." : "Aucune IA n'a pu répondre.") +
    (SECOURS_CLE ? "" : " Astuce : ajoute une IA de secours (ChatGPT ou Grok) dans les secrets Supabase.") +
    "\nDétail : " + masquerCles(echecs.join(" | ")), 503);
}

async function appelerModele(fournisseur, cle, modele, systeme, messages, delai) {
  let r, d;
  if (fournisseur === "gemini") {
    const corps = (avecReflexion) => JSON.stringify({
      systemInstruction: { parts: [{ text: systeme }] },
      contents: messages.map((m) => ({ role: m.role === "assistant" ? "model" : "user", parts: [...(m.images || []).map((im) => ({ inline_data: { mime_type: im.mime, data: im.data } })), { text: m.content }] })),
      generationConfig: { temperature: 0.4, maxOutputTokens: 16384, ...(avecReflexion ? { thinkingConfig: { thinkingBudget: 512 } } : {}) },
    });
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(modele)}:generateContent`;
    const opts = (c) => ({ method: "POST", headers: { "Content-Type": "application/json", "x-goog-api-key": cle }, body: c });
    r = await fetchLimite(url, opts(corps(true)), delai);
    d = await r.json().catch(() => ({}));
    // certains modèles n'acceptent pas le réglage de réflexion : on réessaie sans
    if (r.status === 400 && /thinking/i.test((d.error && d.error.message) || "")) {
      r = await fetchLimite(url, opts(corps(false)), delai);
      d = await r.json().catch(() => ({}));
    }
    if (!r.ok) throw Object.assign(new ErreurIA(`L'IA (Gemini) a refusé la demande : ${(d.error && d.error.message) || r.status}`, 502), { code: r.status });
    const texte = (((d.candidates || [])[0] || {}).content || { parts: [] }).parts.filter((p) => !p.thought).map((p) => p.text || "").join("");
    if (!texte) throw Object.assign(new ErreurIA("L'IA n'a rien répondu (contenu peut-être bloqué par ses filtres).", 502), { code: 502 });
    return texte;
  }
  if (fournisseur === "anthropic") fournisseur = "claude";
  if (fournisseur === "claude") {
    r = await fetchLimite("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-api-key": cle, "anthropic-version": "2023-06-01" },
      body: JSON.stringify({ model: modele, max_tokens: 8192, system: systeme, messages: messages.map((m) => (m.images && m.images.length ? { role: m.role, content: [...m.images.map((im) => ({ type: "image", source: { type: "base64", media_type: im.mime, data: im.data } })), { type: "text", text: m.content }] } : { role: m.role, content: m.content })) }),
    }, delai);
    d = await r.json().catch(() => ({}));
    if (!r.ok) throw Object.assign(new ErreurIA(`L'IA (Claude) a refusé la demande : ${(d.error && d.error.message) || r.status}`, 502), { code: r.status });
    return (d.content || []).map((c) => c.text || "").join("");
  }
  const base = fournisseur === "xai" || fournisseur === "grok" ? "https://api.x.ai/v1" : "https://api.openai.com/v1";
  r = await fetchLimite(`${base}/chat/completions`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${cle}` },
    body: JSON.stringify({ model: modele, messages: [{ role: "system", content: systeme }, ...messages.map((m) => (m.images && m.images.length ? { role: m.role, content: [...m.images.map((im) => ({ type: "image_url", image_url: { url: `data:${im.mime};base64,${im.data}` } })), { type: "text", text: m.content }] } : { role: m.role, content: m.content }))] }),
  }, delai);
  d = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new ErreurIA(`L'IA (${fournisseur}) a refusé la demande : ${(d.error && d.error.message) || r.status}`, 502), { code: r.status });
  return ((d.choices || [])[0] || { message: {} }).message.content || "";
}

/* ---------- Envoi sur Discord (webhook du salon des dés) ---------- */
const SITE = (Deno.env.get("SITE_URL") || "https://saomino.github.io/Aetheria-RP-/").replace(/\/?$/, "/");
const court = (t, n) => String(t ?? "").replace(/\s+/g, " ").trim().slice(0, n);
const sg = (n) => (n >= 0 ? "+ " + n : "− " + Math.abs(n));
const NOMS_SENS = { attaque: "⚔️ attaque", defense: "🛡️ défense", soutien: "💚 soutien" };
function formuleDiscord(c) {
  const p = [`🎲 **${c.de}**`];
  if (c.bonus_race) p.push(`${sg(c.bonus_race)} (${court(c.race || "race", 40)})`);
  if (c.bonus_perso) p.push(`${sg(c.bonus_perso)} (expérience)`);
  if (c.bonus_extra) p.push(`${sg(c.bonus_extra)} (bonus)`);
  return p.join(" ") + ` = **${c.total}**`;
}
const lienFiche = (c) => (c.fiche_id ? `[${court(c.nom, 80)}](${SITE}#/f/${encodeURIComponent(c.fiche_id)})` : court(c.nom || c.race || "Anonyme", 80));

async function envoyerDiscord(profil, corps) {
  // salon des dés : lancers et roues de pouvoirs ; salon des missions : tirages de mission
  const salon = corps.salon === "missions" || corps.salon === "des" ? corps.salon : corps.type === "tirage" ? "missions" : "des";
  const secret = salon === "missions" ? "DISCORD_WEBHOOK_MISSIONS" : "DISCORD_WEBHOOK";
  const url = Deno.env.get(secret) || "";
  if (!/^https:\/\/(discord|discordapp)\.com\/api\/webhooks\//.test(url))
    throw new ErreurIA(`Le salon Discord ${salon === "missions" ? "des missions" : "des dés"} n'est pas encore branché : il manque le secret ${secret} dans Supabase.`, 400);
  const lieu = court(corps.lieu, 80);
  const pied = { text: `Tiré sur Aetheria par ${court(profil.pseudo, 40)}${lieu ? " · 📍 " + lieu : ""}` };
  let embed;
  if (corps.type === "lancer") {
    const l = (await db(`lancers?id=eq.${encodeURIComponent(String(corps.lancer_id || ""))}&select=*`))[0];
    if (!l) throw new ErreurIA("Lancer introuvable.", 404);
    if (l.auteur_id !== profil.id && profil.role !== "admin") throw new ErreurIA("Tu ne peux envoyer que tes propres lancers.", 403);
    if (Date.now() - new Date(l.cree_le).getTime() > 30 * 60000) throw new ErreurIA("Ce lancer date de plus de 30 minutes : relance les dés.", 400);
    const d = l.donnees;
    if (l.mode === "combat") {
      const g = d.gagnant;
      embed = {
        title: `⚔️ ${court(d.a.nom || "Attaquant", 60)} attaque ${court(d.d.nom || "Défenseur", 60)}`,
        color: g === "attaquant" ? 0xc9706b : g === "defenseur" ? 0x7fc8f8 : 0xe3b866,
        fields: [
          { name: `⚔️ ${court(d.a.nom || "Attaquant", 80)}`, value: formuleDiscord(d.a) },
          { name: `🛡️ ${court(d.d.nom || "Défenseur", 80)}`, value: formuleDiscord(d.d) },
        ],
        description: g === "attaquant" ? `💥 ${lienFiche(d.a)} **touche** : ${d.degats} dégât${d.degats > 1 ? "s" : ""}`
          : g === "defenseur" ? `🛡️ ${lienFiche(d.d)} **pare l'attaque**` : "⚖️ **Égalité**",
      };
    } else {
      embed = { title: `${NOMS_SENS[d.a.sens] || "🎲"} — ${court(d.a.nom || d.a.race || "Lancer", 80)}`, color: 0xe3b866, description: formuleDiscord(d.a) + (d.a.fiche_id ? `\n${lienFiche(d.a)}` : "") };
    }
    pied.text += " · lancer vérifié ✔";
  } else if (corps.type === "roue") {
    embed = {
      title: `🎡 ${court(corps.roue || "Roue", 80)}${corps.perso ? " — " + court(corps.perso, 60) : ""}`,
      color: 0x6a4c93,
      description: `**${court(corps.nom, 80)}**${corps.effet ? "\n" + court(corps.effet, 1500) : ""}`,
    };
  } else if (corps.type === "tirage") {
    const equipe = (Array.isArray(corps.equipe) ? corps.equipe : []).slice(0, 12).map((n) => court(n, 60)).filter(Boolean);
    embed = {
      title: "🎯 Tirage de mission", color: 0x2f6f6a,
      fields: [
        ...(equipe.length ? [{ name: "👥 Équipe", value: equipe.join(", ") }] : []),
        ...(corps.mission ? [{ name: "📜 Mission", value: court(corps.mission, 300) }] : []),
        ...(corps.difficulte ? [{ name: "⭐ Difficulté", value: `Rang **${court(corps.difficulte, 10)}**${corps.description ? " — " + court(corps.description, 200) : ""}` }] : []),
      ],
      description: corps.scenario ? court(corps.scenario, 3500) : undefined,
    };
  } else if (corps.type === "jeu") {
    embed = { title: court(corps.titre || "Mini-jeu", 250), color: 0xf5d08a, description: court(corps.texte, 3500) || undefined };
  } else throw new ErreurIA("Type d'envoi inconnu.");
  embed.footer = pied;
  embed.timestamp = new Date().toISOString();
  const r = await fetch(url + (url.includes("?") ? "&" : "?") + "wait=true", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: "Aetheria", embeds: [embed], allowed_mentions: { parse: [] } }),
  });
  if (r.status === 404 || r.status === 401) throw new ErreurIA("Discord refuse le webhook : il a peut-être été supprimé. Crée-en un nouveau et remplace " + secret + " dans Supabase.", 502);
  if (r.status === 429) throw new ErreurIA("Discord demande d'attendre quelques secondes avant le prochain envoi.", 429);
  if (!r.ok) throw new ErreurIA("Discord a refusé le message (" + r.status + ").", 502);
  return reponse({ ok: true });
}

/* ---------- Point d'entrée ---------- */

/* =====================================================================
   COHÉRENCE DU WIKI (mode "coherence")
   1. L'IA lit la fiche et en extrait les FAITS (naissance, race, lieu, liens familiaux, pouvoirs…)
   2. Des RÈGLES fixes comparent ces faits à ceux de toutes les autres fiches (sans IA)
   3. L'IA compare la fiche aux fiches liées (et au canon de tout le monde) et propose des corrections
   4. Tout est rangé dans les tables canon_faits et coherence (le site affiche, l'auteur applique ou ignore)
   Une fiche « canon validé » (admin) a la priorité : en cas de conflit, c'est l'autre fiche qu'on corrige.
   ===================================================================== */
const RELATIONS = [
  // êtres vivants
  "naissance", "lieu_naissance", "mort", "age", "sexe", "race", "origine", "vit_a", "metier", "apparence", "taille", "statut", "objectif", "trait_caractere", "membre_de", "dirige", "parent_de", "enfant_de", "frere_soeur_de", "epoux_de", "amant_de", "allie_de", "ennemi_de", "maitre_de", "eleve_de", "pouvoir", "arme", "rang", "titre",
  // lieux, royaumes, régions
  "situe_dans", "capitale", "gouverne_par", "monnaie", "frontiere_avec", "langue", "climat", "population", "ressource",
  // factions, peuples, créatures
  "siege", "chef", "but", "habitat", "element", "regime", "esperance_de_vie", "trait",
  // objets, magie, divinités
  "cree_par", "possede", "possede_par", "materiau", "lieu_actuel", "effet", "source", "limite", "cout", "domaine", "culte",
  // histoire
  "evenement", "fondation", "destruction", "participe_a", "cause", "consequence", "autre",
];
// une seule valeur possible par sujet (deux valeurs différentes = contradiction)
const UNIQUES = new Set(["naissance", "mort", "race", "origine", "fondation", "destruction", "situe_dans", "capitale", "monnaie", "gouverne_par", "materiau", "cree_par", "element"]);
// une seule valeur à un moment donné : deux valeurs = à vérifier (ça a pu changer avec le temps)
const ACTUELS = new Set(["possede_par", "lieu_actuel", "chef", "siege", "vit_a", "dirige"]);
const RECIPROQUES = { parent_de: "enfant_de", enfant_de: "parent_de", frere_soeur_de: "frere_soeur_de", epoux_de: "epoux_de", maitre_de: "eleve_de", eleve_de: "maitre_de" };
const normal = (t) => String(t || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9 ]+/g, " ").replace(/\s+/g, " ").trim();
async function empreinte(f) {
  const t = JSON.stringify([f.titre, f.resume, f.infos, f.contenu, f.annee, f.categorie]);
  const h = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(t));
  return [...new Uint8Array(h)].slice(0, 12).map((b) => b.toString(16).padStart(2, "0")).join("");
}
const anneeDe = (v) => { const m = String(v || "").match(/-?\d{1,6}/); return m ? parseInt(m[0], 10) : null; };

const CONSIGNE_COHERENCE = (f, nomMonde, reglesMonde) => `Tu es le gardien du canon de ${nomMonde}. Tu vérifies la fiche « ${f.titre} » (${NOMS_CAT[f.categorie] || f.categorie}).
Tu disposes : de la FICHE À VÉRIFIER, des FICHES LIÉES (textes complets), du CANON (faits courts de toutes les autres fiches) et des CONFLITS déjà trouvés par les règles automatiques.
Les fiches marquées [CANON VALIDÉ] font foi : en cas de conflit avec elles, c'est l'autre fiche qui doit être corrigée.

Réponds UNIQUEMENT en JSON, sans texte autour :
{
 "faits": [ {"sujet":"titre exact d'une fiche ou nom","relation":"une de : ${RELATIONS.join(", ")}","valeur":"valeur courte (pour une date : l'année en chiffres)","extrait":"phrase exacte de la fiche"} ],
 "problemes": [ {"gravite":"contradiction|risque","titre":"résumé en une ligne","detail":"explication courte qui cite les deux versions","fiches":["titres exacts des fiches concernées"],"a_corriger":"titre exact de la fiche qui devrait changer","extrait":"phrase exacte en cause, copiée de la fiche à corriger","avant":"passage EXACT (copié mot pour mot) de la fiche à corriger, ou vide","apres":"le même passage corrigé, ou vide"} ],
 "ameliorations": [ {"titre":"idée en une ligne","detail":"comment l'intégrer, cohérent avec le monde","fiches":["fiches liées éventuelles"]} ]
}
Règles :
- Sens des liens : « A parent_de B » veut dire que A est le père ou la mère de B ; « A enfant_de B » que A est l'enfant de B. Les faits sur un proche (âge, métier…) ont ce proche pour sujet, pas la fiche.
- "faits" : TOUS les faits importants et sûrs de la fiche à vérifier (souvent 20 à 60 pour une fiche détaillée, jamais seulement 5) : chaque ligne d'identité, chaque membre de la famille, chaque arme et équipement important, chaque lieu, chaque date, chaque limite de pouvoir. Le sujet est souvent la fiche elle-même. N'invente rien. Selon le genre de fiche :
  · personnage, divinité : dates, race, origine, lieu de vie, liens (famille, maître, alliés, ennemis, faction), pouvoirs, armes, rang, titre, domaine ;
  · lieu, royaume, ville, région : situe_dans, capitale, gouverne_par, monnaie, frontiere_avec, langue, climat, population, ressource, fondation, destruction ;
  · faction, guilde, ordre : chef, siege, but, fondation, allie_de, ennemi_de, membres connus (sujet = le membre, relation membre_de) ;
  · peuple, race, créature : habitat, origine, element, regime, esperance_de_vie, trait, pouvoir, ennemi_de ;
  · objet, artefact : cree_par, materiau, possede_par (son propriétaire actuel), lieu_actuel, effet, limite, cout, fondation (création) ;
  · magie : source, effet, limite, cout, qui peut l'utiliser ;
  · événement, histoire, chronique : evenement (valeur = année), participe_a (sujet = le participant), cause, consequence, lieu (situe_dans).
- "problemes" : seulement de VRAIES incohérences, quel que soit le genre de fiche : dates ou âges impossibles, chronologie contradictoire (un objet utilisé avant sa création, un royaume cité après sa destruction, un événement où participe un mort), même personne avec deux races ou deux naissances, lieu placé dans deux royaumes, royaume avec deux capitales ou deux monnaies, frontières qui ne collent pas, objet créé par deux personnes ou possédé par deux personnes en même temps, faction avec deux chefs à la même époque, alliance et guerre en même temps entre deux mêmes factions, créature hors de son milieu ou d'un élément contraire, magie qui contredit ses propres limites, lien familial contredit, pouvoir qui contredit la race ou le rang, contradiction interne à la fiche, règle du monde non respectée. « contradiction » = deux affirmations ne peuvent pas être vraies ensemble ; « risque » = c'est peu crédible ou flou au point de créer des conflits. Pas de goûts personnels, pas d'orthographe. Liste vide s'il n'y a rien : c'est une bonne réponse.
- Une correction ("avant"/"apres") doit être minimale et respecter le style de l'auteur ; "avant" doit exister mot pour mot dans la fiche à corriger. Si tu ne peux pas proposer une correction sûre, laisse-les vides.
- Pour chaque CONFLIT trouvé par les règles, dis s'il est réel (garde-le dans "problemes" avec une correction) ou faux (ignore-le).
- "ameliorations" : 0 à 4 idées pour enrichir la fiche ou la relier au reste du monde (liens possibles avec d'autres fiches, section manquante, pouvoir trop vague, élément mentionné sans fiche).
${reglesMonde ? `- Règles propres à ce monde :\n${reglesMonde}` : ""}`;

// règles du monde vérifiées sans IA (mots interdits ou à signaler)
// (mana et instruments : règles de l'ancien RP, Aetheria seulement)
const REGLES_TEXTE = (monde) => [
  ...(monde === "aetheria" ? [{ re: /\bmana\b/i, gravite: "suggestion", titre: "La fiche parle de mana", detail: "L'ancien RP n'utilise pas de mana ni de fatigue : mieux vaut décrire les limites du pouvoir autrement (durée, conditions, contrecoup…)." },
  { re: /\b(fl[uû]te|luth|lyre|harpe|violon|tambour|instrument de musique)\b[^.]{0,60}\b(combat|frapp|attaqu|arme|tue)/i, gravite: "risque", titre: "Un instrument de musique utilisé pour combattre", detail: "Règle du RP : personne ne se bat avec un instrument de musique." }] : []),
  ...(monde === "veltarion" ? [{ re: /pi[eè]ces? d'or/i, gravite: "risque", titre: "« Pièces d'or » à Veltarion", detail: "Veltarion n'a pas de pièces d'or : Ban Liang (Tianzhou), Dékhar (Nékhar), oboles/kratos/drachmes (Lakonos) ou deniers/sesterces/aurei (Ortherion)." }] : []),
];

function verifierParRegles(cible, faitsCible, faitsAutres, fiches) {
  const out = [], parTitre = new Map(fiches.map((f) => [normal(f.titre), f]));
  const texteCible = `${cible.resume || ""}\n${cible.contenu || ""}`;
  // 1) une seule naissance / race / origine… par sujet
  for (const a of faitsCible.filter((x) => UNIQUES.has(x.relation))) {
    for (const b of faitsAutres.filter((x) => x.relation === a.relation && normal(x.sujet) === normal(a.sujet))) {
      const diff = ["naissance", "mort", "fondation", "destruction"].includes(a.relation) ? (anneeDe(a.valeur) !== null && anneeDe(b.valeur) !== null && anneeDe(a.valeur) !== anneeDe(b.valeur)) : normal(a.valeur) !== normal(b.valeur) && !normal(a.valeur).includes(normal(b.valeur)) && !normal(b.valeur).includes(normal(a.valeur));
      if (!diff) continue;
      const fb = fiches.find((f) => f.id === b.fiche_id);
      out.push({ gravite: "contradiction", titre: `${a.sujet} : ${a.relation} « ${a.valeur} » ici, « ${b.valeur} » dans ${fb ? fb.titre : "une autre fiche"}`, detail: `« ${a.extrait || a.valeur} » contre « ${b.extrait || b.valeur} ».`, autre: fb, extrait: a.extrait, couvre: [normal(String(anneeDe(b.valeur) ?? b.valeur))] });
    }
  }
  // 1 bis) une seule valeur à la fois (propriétaire, chef, lieu actuel…) : à vérifier, ça a pu changer
  for (const a of faitsCible.filter((x) => ACTUELS.has(x.relation))) {
    for (const b of faitsAutres.filter((x) => x.relation === a.relation && normal(x.sujet) === normal(a.sujet) && normal(x.valeur) !== normal(a.valeur) && !normal(x.valeur).includes(normal(a.valeur)) && !normal(a.valeur).includes(normal(x.valeur)))) {
      const fb = fiches.find((f) => f.id === b.fiche_id);
      out.push({ gravite: "risque", titre: `${a.sujet} : ${a.relation.replace(/_/g, " ")} « ${a.valeur} » ici, « ${b.valeur} » dans ${fb ? fb.titre : "une autre fiche"}`, detail: "Possible si ça a changé avec le temps : précise-le (date, événement) dans l'une des fiches.", autre: fb, extrait: a.extrait, couvre: [normal(b.valeur)] });
    }
  }
  // 1 ter) alliés et ennemis en même temps
  for (const a of faitsCible.filter((x) => x.relation === "allie_de" || x.relation === "ennemi_de")) {
    const inverse = a.relation === "allie_de" ? "ennemi_de" : "allie_de";
    const b = [...faitsCible, ...faitsAutres].find((x) => x.relation === inverse && ((normal(x.sujet) === normal(a.sujet) && normal(x.valeur) === normal(a.valeur)) || (normal(x.sujet) === normal(a.valeur) && normal(x.valeur) === normal(a.sujet))));
    if (b) { const fb = fiches.find((f) => f.id === b.fiche_id); out.push({ gravite: "risque", titre: `${a.sujet} et ${a.valeur} : alliés et ennemis à la fois`, detail: `« ${a.extrait || a.relation} » contre « ${b.extrait || b.relation} »${fb ? ` (${fb.titre})` : ""}. Précise l'époque si l'alliance a changé.`, autre: fb, extrait: a.extrait, couvre: [normal(a.valeur)], couvreMot: /alli|ennemi|guerre/ }); }
  }
  // 2) liens à sens unique : A dit être le frère/l'enfant/l'époux de B, mais la fiche de B ne cite pas A
  for (const a of faitsCible.filter((x) => RECIPROQUES[x.relation])) {
    const fb = parTitre.get(normal(a.valeur)); if (!fb || fb.id === cible.id) continue;
    const texteB = normal(`${fb.resume || ""} ${fb.contenu || ""} ${(fb.infos || []).map((i) => i && i.valeur).join(" ")}`);
    const prenom = normal(a.sujet).split(" ")[0];
    if (!texteB.includes(normal(a.sujet)) && !(prenom.length > 3 && texteB.includes(prenom)))
      out.push({ gravite: "risque", titre: `Lien à sens unique : ${a.sujet} → ${fb.titre}`, detail: `Cette fiche dit « ${a.extrait || a.relation + " " + a.valeur} », mais la fiche « ${fb.titre} » ne mentionne pas ${a.sujet}.`, aCorriger: fb, autre: cible, extrait: a.extrait, couvre: [normal(fb.titre)], couvreMot: /famill|frere|soeur|parent|enfant|epou|mari|femme|maitre|eleve|lien/ });
  }
  // 3) un parent né après (ou presque en même temps que) son enfant
  const naissances = new Map();
  for (const x of [...faitsCible, ...faitsAutres]) if (x.relation === "naissance" && anneeDe(x.valeur) !== null) naissances.set(normal(x.sujet), anneeDe(x.valeur));
  for (const a of faitsCible.filter((x) => x.relation === "parent_de" || x.relation === "enfant_de")) {
    const [parent, enfant] = a.relation === "parent_de" ? [a.sujet, a.valeur] : [a.valeur, a.sujet];
    const np = naissances.get(normal(parent)), ne = naissances.get(normal(enfant));
    if (np !== undefined && ne !== undefined && ne - np < 12)
      out.push({ gravite: ne <= np ? "contradiction" : "risque", titre: `${parent} (né en ${np}) parent de ${enfant} (né en ${ne})`, detail: ne <= np ? "Le parent est né après son enfant." : `Seulement ${ne - np} ans d'écart entre le parent et l'enfant.`, extrait: a.extrait });
  }
  // 4) liens [[...]] vers des fiches qui n'existent pas
  const absents = [...new Set([...texteCible.matchAll(/\[\[([^\]|]{2,80})(?:\|[^\]]*)?\]\]/g)].map((m) => m[1].trim()))].filter((t) => !parTitre.has(normal(t)));
  if (absents.length) out.push({ gravite: "suggestion", titre: `Fiche${absents.length > 1 ? "s" : ""} à créer : ${absents.slice(0, 6).join(", ")}`, detail: "Ces liens mènent à des fiches qui n'existent pas encore." });
  // 5) règles du monde
  for (const r of REGLES_TEXTE(cible.monde || "aetheria")) { const m = texteCible.match(r.re); if (m) out.push({ gravite: r.gravite, titre: r.titre, detail: r.detail, extrait: phraseAutour(texteCible, m.index) }); }
  return out;
}
const phraseAutour = (t, i) => { const d = Math.max(t.lastIndexOf(".", i) + 1, t.lastIndexOf("\n", i) + 1, 0); let f = t.slice(i).search(/[.\n]/); f = f < 0 ? t.length : i + f + 1; return t.slice(d, Math.min(f, d + 400)).trim(); };

async function verifierCoherence(profil, corps, fiches, monde, nomMonde) {
  const cible = fiches.find((f) => f.id === corps.fiche_id);
  if (!cible) throw new ErreurIA("Fiche introuvable.", 404);
  const emp = await empreinte(cible);
  const [etat] = (await db(`coherence_etat?fiche_id=eq.${cible.id}&select=empreinte,verifie_le`).catch(() => [])) || [];
  const lire = async () => ({
    problemes: await db(`coherence?or=(fiche_id.eq.${cible.id},fiches_liees.cs.{${cible.id}})&statut=eq.ouvert&order=cree_le.desc&select=*`),
    deja: true,
  });
  const nbFaits = ((await db(`canon_faits?fiche_id=eq.${cible.id}&select=id&limit=1`).catch(() => [])) || []).length;
  if (etat && etat.empreinte === emp && nbFaits && !corps.force) return reponse({ ...(await lire()), inchange: true });
  if (etat && Date.now() - new Date(etat.verifie_le).getTime() < 20000) throw new ErreurIA("Vérification déjà en cours ou toute récente : réessaie dans quelques secondes.", 429);
  await db("coherence_etat?on_conflict=fiche_id", { method: "POST", headers: { Prefer: "resolution=merge-duplicates" }, body: JSON.stringify({ fiche_id: cible.id, empreinte: etat ? etat.empreinte : "en-cours", verifie_le: new Date().toISOString() }) });

  // canon de tout le monde (faits des autres fiches)
  const idsMonde = new Set(fiches.map((f) => f.id));
  const faitsAutres = ((await db(`canon_faits?select=fiche_id,sujet,relation,valeur,annee,extrait&limit=20000`).catch(() => [])) || []).filter((x) => x.fiche_id !== cible.id && idsMonde.has(x.fiche_id));
  // fiches liées : citées par la cible, qui citent la cible, ou qui partagent un sujet de fait
  const nc = normal(cible.titre), prenomC = nc.split(" ")[0], texteC = normal(`${cible.resume || ""} ${cible.contenu || ""} ${(cible.infos || []).map((i) => i && i.valeur).join(" ")}`);
  const score = (f) => {
    if (f.id === cible.id) return -1;
    const nf = normal(f.titre), tf = normal(`${f.resume || ""} ${f.contenu || ""}`);
    let s = 0;
    if (nf.length > 2 && texteC.includes(nf)) s += 3;
    if (tf.includes(nc) || (prenomC.length > 3 && tf.includes(prenomC))) s += 3;
    if (faitsAutres.some((x) => x.fiche_id === f.id && normal(x.sujet) === nc)) s += 2;
    if (f.canon_valide) s += 1;
    return s;
  };
  const liees = fiches.map((f) => ({ f, s: score(f) })).filter((x) => x.s > 0).sort((a, b) => b.s - a.s).slice(0, 10).map((x) => x.f);
  const titreDe = new Map(fiches.map((f) => [f.id, f.titre]));
  const canonTxt = faitsAutres.filter((x) => !liees.some((l) => l.id === x.fiche_id)).slice(0, 1500)
    .map((x) => `- ${x.sujet} | ${x.relation} | ${x.valeur} (${titreDe.get(x.fiche_id) || "?"}${fiches.find((f) => f.id === x.fiche_id && f.canon_valide) ? ", canon validé" : ""})`).join("\n");

  // conflits par règles AVANT l'IA, avec les anciens faits de la cible (s'ils existent) : l'IA les confirme ou les écarte
  const anciensFaits = ((await db(`canon_faits?fiche_id=eq.${cible.id}&select=sujet,relation,valeur,annee,extrait`).catch(() => [])) || []);
  const conflitsAvant = verifierParRegles(cible, anciensFaits, faitsAutres, fiches);
  const marque = (f) => (f.canon_valide ? " [CANON VALIDÉ]" : "");
  const messages = [{
    role: "user",
    content: `# FICHE À VÉRIFIER${marque(cible)}\n${ficheTexte(cible, true, 45000)}\n\n# FICHES LIÉES\n${liees.map((f) => ficheTexte(f, true, 6000) + marque(f)).join("\n\n") || "(aucune)"}` +
      `\n\n# CANON (faits des autres fiches)\n${canonTxt || "(pas encore de canon enregistré)"}` +
      `\n\n# CONFLITS TROUVÉS PAR LES RÈGLES\n${conflitsAvant.filter((c) => c.gravite !== "suggestion").map((c) => `- ${c.titre} — ${c.detail}`).join("\n") || "(aucun)"}` +
      `\n\n# CONSIGNE\n${CONSIGNE_COHERENCE(cible, nomMonde, fiches.filter((f) => f.categorie === "regles" && f.id !== cible.id).map((f) => `[[${f.titre}]] : ${nettoyer(`${f.resume || ""}\n${f.contenu || ""}`).slice(0, 4000)}`).join("\n\n").slice(0, 12000))}`,
  }];
  const annuler = () => etat ? db(`coherence_etat?fiche_id=eq.${cible.id}`, { method: "PATCH", body: JSON.stringify({ verifie_le: etat.verifie_le }) }).catch(() => {}) : db(`coherence_etat?fiche_id=eq.${cible.id}`, { method: "DELETE" }).catch(() => {});
  let rep;
  try { rep = await appelerIA(SYSTEME.replace(/Aetheria/g, nomMonde), messages); }
  catch (e) { await annuler(); throw e; }
  const o = extraireJSON(rep.texte);
  if (!o || typeof o !== "object" || !Array.isArray(o.faits) || !o.faits.length) {
    await annuler();
    throw new ErreurIA(`L'IA n'a pas rendu une réponse lisible pour « ${cible.titre} » (fiche peut-être trop longue). Réessaie : la fiche n'a pas été marquée comme vérifiée.`, 502);
  }
  const faits = (Array.isArray(o.faits) ? o.faits : []).filter((x) => x && x.sujet && x.valeur).slice(0, 90).map((x) => ({
    fiche_id: cible.id, monde: cible.monde || monde, sujet: String(x.sujet).slice(0, 120), relation: RELATIONS.includes(String(x.relation)) ? String(x.relation) : "autre",
    valeur: String(x.valeur).slice(0, 200), annee: ["naissance", "mort", "evenement", "fondation", "destruction"].includes(String(x.relation)) ? anneeDe(x.valeur) : null, extrait: String(x.extrait || "").slice(0, 400) || null,
  }));
  // faits sûrs lus sans IA : l'encadré d'infos et les lignes « Clé : valeur » du texte (identité, arme, rang…).
  // On suit le SUJET de chaque partie : sous « Famille » ou « Néfer — Père », les lignes parlent de Néfer, pas de la fiche.
  const nf = (t) => normal(String(t || "").replace(/œ/g, "oe").replace(/Œ/g, "Oe"));
  const nettoyerV = (t) => String(t || "").replace(/\[\/?[a-z]+(=[^\]]*)?\]/gi, "").replace(/\[\[|\]\]|\*\*|__/g, "").replace(/\s+/g, " ").trim().replace(/[.;,]+$/, "");
  const VIDE = /^(aucun|aucune|inconnu|inconnue|neant|non|non connu|non defini|a definir|n a|nc|\?|-|—)( .*)?$/;
  const CLES = [[/esp[eè]ce|^race$|^peuple$/, "race"], [/^(royaume|nationalite|origine|pays|patrie|royaume d origine)$/, "origine"], [/lieu de naissance|^naissance$|^ne a$|^nee a$/, "lieu_naissance"], [/arme/, "arme"], [/armure|protection/, "possede"], [/^rang$|^grade$/, "rang"], [/profession|m[ée]tier|fonction|occupation/, "metier"], [/[ée]l[ée]ment|affinit/, "element"], [/^magie$|^pouvoir|aptitude/, "pouvoir"], [/^[aâ]ge$/, "age"], [/^sexe$|^genre$/, "sexe"], [/^taille$/, "taille"], [/situation|^statut|etat civil/, "statut"], [/affiliation|allegeance|appartenance|faction|^ordre$|^guilde$|^clan$|^maison$/, "membre_de"], [/proprietaire|^maitre$|appartient a/, "possede_par"], [/collier|^objet|artefact/, "possede"], [/^poids$/, "taille"], [/date de naissance|^ne en$|^nee en$/, "naissance"], [/^capitale$/, "capitale"], [/^monnaie/, "monnaie"], [/souverain|^roi$|^reine$|dirigeant|^chef$|empereur|imperatrice/, "gouverne_par"], [/langue/, "langue"], [/^population/, "population"], [/^habitat/, "habitat"], [/^titre/, "titre"]];
  const FAMILLE = /^(pere|mere|frere|soeur|fils|fille|epoux|epouse|mari|femme|oncle|tante|grand pere|grand mere|cousin|cousine|demi frere|demi soeur|parent|parents)$/;
  const lus = [];
  const ajouterLu = (sujet, relation, valeur, extrait) => {
    const v = nettoyerV(valeur); if (!sujet || !v || v.length > 180) return;
    // « Arme : aucune », « Magie : aucune » sont des faits utiles (il n'en a pas) ; « inconnu » ne dit rien
    if (VIDE.test(normal(v)) && !(["pouvoir", "arme"].includes(relation) && /^aucun/.test(normal(v)))) return;
    lus.push({ sujet: nettoyerV(sujet), relation, valeur: v, extrait });
  };
  const lienFamille = (role, nom, extrait) => {
    const r = nf(role).replace(/^(petit|petite|jeune) /, "");
    if (/^(pere|mere|parent|grand)/.test(r)) ajouterLu(nom, "parent_de", cible.titre, extrait);
    else if (/frere|soeur|cousin/.test(r)) ajouterLu(cible.titre, "frere_soeur_de", nom, extrait);
    else if (/fils|fille/.test(r)) ajouterLu(cible.titre, "parent_de", nom, extrait);
    else if (/epou|mari|femme/.test(r)) ajouterLu(cible.titre, "epoux_de", nom, extrait);
  };
  const lireLigne = (sujet, cle, valeur, extrait) => {
    const c = nf(nettoyerV(cle)).replace(/^(petit|petite|grand|grande|jeune|aine|ainee|cadet|cadette|demi) (frere|soeur)$/, "$2").replace(/ (aine|ainee|cadet|cadette)$/, ""); if (!c || c.length > 40) return;
    if (FAMILLE.test(c)) { lienFamille(c, String(valeur).split(/\s+[-—–(]|,/)[0], extrait); return; }
    if (!sujet) return;
    const r = (CLES.find(([re]) => re.test(c)) || [])[1]; if (!r) return;
    ajouterLu(sujet, r, valeur, extrait);
  };
  for (const i of (cible.infos || [])) if (i && i.cle) lireLigne(cible.titre, i.cle, i.valeur, `${i.cle} : ${i.valeur}`);
  const SECTIONS_FICHE = /identit|apparence|physique|personnalit|caract|histoire|pass[ée]|pouvoir|magie|capacit|comp[ée]tence|[ée]quipement|inventaire|objectif|statistique|information|g[ée]n[ée]ral|profil|fiche/;
  const SECTIONS_AUTRES = /famille|proche|entourage|relation|lien|alli[ée]|ennemi|rival|ami|membre|personnage/;
  let sujet = cible.titre;
  for (const brute of String(cible.contenu || "").split(/\n/)) {
    const ligne = nettoyerV(brute.replace(/^[\s*\-•>]+/, ""));
    if (!ligne) continue;
    // titre de partie : « ## Famille », « V. Famille », « IDENTITÉ », « Néfer »
    const titre = /^#{1,6}\s/.test(brute.trim()) || /^[IVXLC]+\.\s/.test(ligne) || (ligne.length < 60 && ligne === ligne.toUpperCase() && /[A-Z]/.test(ligne));
    if (titre) {
      const t = nf(ligne.replace(/^#+\s*|^[IVXLC]+\.\s*/i, ""));
      if (SECTIONS_AUTRES.test(t)) sujet = null;                     // la famille, les relations : chaque personne est nommée ensuite
      else if (SECTIONS_FICHE.test(t) || t.includes(normal(cible.titre).split(" ")[0])) sujet = cible.titre;
      else if (/^[a-z' -]{2,40}$/.test(t) && t.split(" ").length <= 4 && sujet === null) sujet = ligne.replace(/^#+\s*/, "");
      continue;
    }
    // « Néfer — Père », « Shen Wenbo - Père. Forgeron… » : les lignes suivantes parlent de cette personne
    const fam = ligne.match(/^([A-ZÀ-Ý][^-—–:.]{1,40}?)\s+[-—–]\s+([A-Za-zÀ-ÿ-]+(?:\s[a-zà-ÿ-]+)?)\b/);
    if (fam && FAMILLE.test(nf(fam[2]).replace(/^(petit|petite|grand|grande|jeune|demi) (frere|soeur)$/, "$2"))) { lienFamille(fam[2], fam[1], brute.trim().slice(0, 300)); sujet = fam[1].trim(); continue; }
    for (const seg of ligne.split("|")) { const m = seg.trim().match(/^([^:]{2,40})\s*:\s*(.{1,180})$/); if (m) lireLigne(sujet, m[1], m[2], brute.trim().slice(0, 300)); }
  }
  for (const x of lus) {
    const nv = normal(x.valeur), num = (nv.match(/\d+/) || [])[0];
    if (faits.some((y) => y.relation === x.relation && normal(y.sujet) === normal(x.sujet) && (normal(y.valeur) === nv || (x.relation === "age" && num && normal(y.valeur).includes(num)) || normal(y.valeur).includes(nv) || nv.includes(normal(y.valeur))))) continue;
    faits.push({ fiche_id: cible.id, monde: cible.monde || monde, sujet: String(x.sujet).slice(0, 120), relation: x.relation, valeur: String(x.valeur).slice(0, 200), annee: x.relation === "naissance" ? anneeDe(x.valeur) : null, extrait: String(x.extrait || "").slice(0, 400) || null });
  }
  // un lien familial lu dans le texte (« Néfer — Père ») corrige un lien inversé par l'IA (« Bayek parent de Néfer »)
  for (const x of lus.filter((y) => y.relation === "parent_de")) {
    for (let k = faits.length - 1; k >= 0; k--) { const y = faits[k]; if (y.relation === "parent_de" && normal(y.sujet) === normal(x.valeur) && normal(y.valeur) === normal(x.sujet)) faits.splice(k, 1); }
  }
  // un seul nom pour la fiche : « Shen », « Shen Zhiyuan », « Zhiyuan » = la même personne (le titre de la fiche)
  const nTitre = normal(cible.titre);
  // proches nommés dans le texte (« Shen Wenbo — Père ») : jamais confondus avec la fiche, même s'ils portent le même nom de famille
  const proches = new Set(lus.filter((x) => ["parent_de", "frere_soeur_de", "epoux_de"].includes(x.relation)).flatMap((x) => [x.sujet, x.valeur]).map(normal).filter((n) => n !== nTitre));
  // le nom complet que l'IA donne à la personne de la fiche : celui qui porte son identité (race, sexe, rang, arme…)
  const IDENTITE = new Set(["race", "sexe", "origine", "rang", "metier", "element", "pouvoir", "arme", "taille", "age"]);
  const alias = new Set([nTitre]);
  for (const f of faits) {
    const x = normal(f.sujet);
    if (!x || proches.has(x) || fiches.some((g) => g.id !== cible.id && normal(g.titre) === x)) continue;
    if (IDENTITE.has(f.relation) && (x.includes(nTitre) || nTitre.includes(x) || x.split(" ").some((m) => m.length >= 3 && nTitre.split(" ").includes(m)))) alias.add(x);
  }
  const memeQueFiche = (n) => { const x = normal(n); return !!x && !proches.has(x) && (alias.has(x) || (x.length >= 3 && nTitre.includes(x))); };
  for (const f of faits) { if (memeQueFiche(f.sujet)) f.sujet = cible.titre; if (["parent_de", "enfant_de", "frere_soeur_de", "epoux_de", "amant_de"].includes(f.relation) && memeQueFiche(f.valeur)) f.valeur = cible.titre; }
  // doublons après regroupement (« 18 » et « 18 ans », même valeur deux fois)
  for (let k = faits.length - 1; k >= 0; k--) {
    const x = faits[k], nv = normal(nettoyerV(x.valeur)), num = (nv.match(/\d+/) || [])[0];
    if (faits.some((y, i) => i < k && y.relation === x.relation && normal(y.sujet) === normal(x.sujet) && (normal(nettoyerV(y.valeur)) === nv || (x.relation === "age" && num && normal(y.valeur).includes(num))))) faits.splice(k, 1);
  }
  // les faits de l'IA aussi : sans balises de couleur, sans « inconnu »
  for (let k = faits.length - 1; k >= 0; k--) { faits[k].valeur = nettoyerV(faits[k].valeur); faits[k].sujet = nettoyerV(faits[k].sujet); if (!faits[k].valeur || (VIDE.test(normal(faits[k].valeur)) && !(["pouvoir", "arme"].includes(faits[k].relation) && /^aucun/.test(normal(faits[k].valeur))))) faits.splice(k, 1); }
  // faits enregistrés (remplacent les anciens de cette fiche)
  await db(`canon_faits?fiche_id=eq.${cible.id}`, { method: "DELETE" });
  if (faits.length) await db("canon_faits", { method: "POST", body: JSON.stringify(faits) });

  // règles fixes avec les NOUVEAUX faits
  const conflits = verifierParRegles(cible, faits, faitsAutres, fiches);
  const parTitre = new Map(fiches.map((f) => [normal(f.titre), f]));
  const contenuDe = (f) => `${f.contenu || ""}`;
  const lignes = [];
  const ajouter = (p) => {
    let aCorriger = p.aCorriger || cible;
    // la fiche « canon validé » n'est pas celle qu'on corrige
    if (aCorriger.canon_valide) {
      const autre = [cible, p.autre, ...(p.fichesIds || []).map((id) => fiches.find((f) => f.id === id))].find((f) => f && !f.canon_valide && f.id !== aCorriger.id);
      if (autre) aCorriger = autre;
    }
    let avant = String(p.avant || "").slice(0, 2000), apres = String(p.apres || "").slice(0, 2000);
    if (!avant || !apres || avant === apres || !contenuDe(aCorriger).includes(avant)) { avant = ""; apres = ""; }
    const liees2 = [...new Set([...(p.fichesIds || []), p.autre && p.autre.id, cible.id].filter((id) => id && id !== aCorriger.id))];
    lignes.push({
      fiche_id: aCorriger.id, origine_id: cible.id, monde: cible.monde || monde, gravite: p.gravite, source: p.source || "ia",
      titre: String(p.titre || "").slice(0, 200), detail: String(p.detail || "").slice(0, 1500) || null, fiches_liees: liees2,
      extrait: String(p.extrait || "").slice(0, 600) || null, correction_avant: avant || null, correction_apres: apres || null,
      cle: normal(`${aCorriger.id} ${p.gravite} ${p.titre}`).slice(0, 200),
    });
  };
  const ia = Array.isArray(o.problemes) ? o.problemes : [];
  for (const p of ia.slice(0, 15)) {
    if (!p || !p.titre || !["contradiction", "risque"].includes(p.gravite)) continue;
    const fichesIds = (Array.isArray(p.fiches) ? p.fiches : []).map((t) => (parTitre.get(normal(t)) || {}).id).filter(Boolean);
    ajouter({ ...p, aCorriger: parTitre.get(normal(p.a_corriger)) || cible, autre: fichesIds.map((id) => fiches.find((f) => f.id === id)).find((f) => f && f.id !== cible.id), fichesIds });
  }
  // conflits des règles : gardés s'ils ne sont pas déjà couverts par l'IA (suggestions toujours gardées)
  for (const c of conflits) {
    const couvert = c.gravite !== "suggestion" && c.couvre && ia.some((p) => { if (!p) return false; const t = normal(`${p.titre} ${p.detail}`); return c.couvre.every((x) => x && t.includes(x)) && (!c.couvreMot || c.couvreMot.test(t)); });
    if (!couvert) ajouter({ ...c, source: "regle" });
  }
  for (const a of (Array.isArray(o.ameliorations) ? o.ameliorations : []).slice(0, 4)) {
    if (!a || !a.titre) continue;
    ajouter({ gravite: "suggestion", titre: a.titre, detail: a.detail, fichesIds: (Array.isArray(a.fiches) ? a.fiches : []).map((t) => (parTitre.get(normal(t)) || {}).id).filter(Boolean) });
  }
  // on garde les problèmes ignorés ou corrigés : ils ne reviennent pas
  const traites = new Set(((await db(`coherence?origine_id=eq.${cible.id}&statut=neq.ouvert&select=cle`).catch(() => [])) || []).map((x) => x.cle));
  const nouvelles = lignes.filter((l, i) => !traites.has(l.cle) && lignes.findIndex((x) => x.cle === l.cle) === i);
  await db(`coherence?origine_id=eq.${cible.id}&statut=eq.ouvert`, { method: "DELETE" });
  if (nouvelles.length) await db("coherence", { method: "POST", body: JSON.stringify(nouvelles) });
  await db("coherence_etat?on_conflict=fiche_id", { method: "POST", headers: { Prefer: "resolution=merge-duplicates" }, body: JSON.stringify({ fiche_id: cible.id, empreinte: emp, verifie_le: new Date().toISOString(), modele: rep.modele }) });
  return reponse({ ...(await lire()), deja: false, faits: faits.length, modele: rep.modele });
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  try {
    if (req.method !== "POST") throw new ErreurIA("Méthode non autorisée.", 405);
    const profil = await utilisateur(req);
    const corps = await req.json().catch(() => ({}));
    const mode = corps.mode;
    if (mode === "discord") return await envoyerDiscord(profil, corps);
    if (!["brouillon", "coherence", "fiche", "global", "question", "des", "scenario", "creer", "corriger", "roues", "rpg", "apparence"].includes(mode)) throw new ErreurIA("Mode inconnu.");

    // Monde demandé (Aetheria, Veltarion…) : l'IA ne voit que les fiches de ce monde, plus les personnages (partagés)
    const monde = /^[a-z0-9-]{2,40}$/.test(String(corps.monde || "")) ? String(corps.monde) : "aetheria";
    const nomMonde = String(corps.nom_monde || "").replace(/[^\p{L}\p{N} '’-]/gu, "").trim().slice(0, 40) || "Aetheria";
    const champsFiches = "id,categorie,titre,resume,infos,contenu,annee,image_url";
    const [toutes, tousMoments] = await Promise.all([
      db(`fiches?select=${champsFiches},monde,canon_valide&order=categorie,titre`).catch(() => db(`fiches?select=${champsFiches},monde&order=categorie,titre`)).catch(() => db(`fiches?select=${champsFiches}&order=categorie,titre`)),
      db("moments?select=texte,quand,fiches&order=cree_le.desc&limit=300"),
    ]);
    const fiches = toutes.filter((f) => f.categorie === "personnages" || (f.monde || "aetheria") === monde);
    const idsMonde = new Set(fiches.filter((f) => f.categorie !== "personnages").map((f) => f.id));
    const moments = monde === "aetheria" ? tousMoments.filter((m) => !(m.fiches || []).length || (m.fiches || []).some((id) => idsMonde.has(id) || fiches.some((f) => f.id === id)))
      : tousMoments.filter((m) => (m.fiches || []).some((id) => idsMonde.has(id)));
    if (!fiches.length) throw new ErreurIA("Le wiki est vide : il n'y a rien à analyser.");

    if (mode === "coherence") return await verifierCoherence(profil, corps, fiches, monde, nomMonde);
    let messages, cible = null;
    if (mode === "fiche") {
      cible = fiches.find((f) => f.id === corps.fiche_id);
      if (!cible) throw new ErreurIA("Fiche introuvable.", 404);
      const mom = moments.filter((m) => (m.fiches || []).includes(cible.id));
      messages = [{
        role: "user",
        content: `${contexteWiki(fiches, moments, { cibleId: cible.id })}\n\n# FICHE À ANALYSER\n${ficheTexte(cible, true, 60000)}` +
          (mom.length ? `\nMoments marquants de cette fiche :\n${mom.map((m) => "- " + (m.quand ? m.quand + " : " : "") + nettoyer(m.texte)).join("\n")}` : "") +
          `\n\n# CONSIGNE\n${CONSIGNE_FICHE(cible)}`,
      }];
    } else if (mode === "des") {
      // un ou plusieurs personnages (25 max par appel)
      const ids = (Array.isArray(corps.fiche_ids) ? corps.fiche_ids : [corps.fiche_id]).filter(Boolean).slice(0, 40);
      var cibles = fiches.filter((f) => ids.includes(f.id));
      if (!cibles.length) throw new ErreurIA("Personnage introuvable.", 404);
      var maxDes = Math.max(1, Math.min(50, parseInt(corps.max, 10) || 5));
      messages = [{
        role: "user",
        content: `${contexteWiki(fiches, moments, { cibleId: cibles.length === 1 ? cibles[0].id : null })}` +
          (cibles.length === 1 ? `\n\n# FICHE À ÉVALUER\n${ficheTexte(cibles[0], true, 60000)}` : "") +
          `\n\n# CONSIGNE\n${CONSIGNE_DES(maxDes, cibles.map((f) => f.titre), texteReperes(corps.reperes), texteDeja(corps.deja, cibles), textePaliers(corps.paliers, maxDes), (Array.isArray(corps.uniques) && corps.uniques.length ? corps.uniques.slice(0, 10).map((u) => String(u).slice(0, 40)).join(", ") : "celesto demoniaque"))}`,
      }];
    } else if (mode === "corriger") {
      cible = fiches.find((x) => x.id === corps.fiche_id);
      if (!cible) throw new ErreurIA("Fiche introuvable.", 404);
      const av = await db(`analyses_ia?fiche_id=eq.${cible.id}&select=contenu&order=cree_le.desc&limit=1`).catch(() => []);
      const brut = { titre: cible.titre, resume: cible.resume || "", infos: Object.fromEntries((cible.infos || []).map((i) => [i.cle, i.valeur || ""])), contenu: String(cible.contenu || "").slice(0, 60000) };
      messages = [{
        role: "user",
        content: `${contexteWiki(fiches, moments, { cibleId: cible.id })}\n\n# FICHE À CORRIGER (texte exact)\n${JSON.stringify(brut)}\n\n# CONSIGNE\n${CONSIGNE_CORRIGER(cible.titre, av && av[0] ? String(av[0].contenu).slice(0, 6000) : "")}`,
      }];
    } else if (mode === "apparence") {
      cible = fiches.find((x) => x.id === corps.fiche_id);
      if (!cible) throw new ErreurIA("Fiche introuvable.", 404);
      // on joint l'image de la fiche (les IA savent regarder une image)
      let images = [];
      if (/^https:\/\//.test(cible.image_url || "")) {
        try {
          const ri = await fetchLimite(cible.image_url, {}, 15000);
          const mime = (ri.headers.get("content-type") || "image/jpeg").split(";")[0];
          const buf = new Uint8Array(await ri.arrayBuffer());
          if (ri.ok && /^image\//.test(mime) && buf.length < 6_000_000) {
            let bin = ""; for (let i = 0; i < buf.length; i += 32768) bin += String.fromCharCode(...buf.subarray(i, i + 32768));
            images = [{ mime, data: btoa(bin) }];
          }
        } catch (_) { images = []; }
      }
      messages = [{ role: "user", images, content: `# FICHE DU PERSONNAGE\n${ficheTexte(cible, true, 20000)}\n\n# CONSIGNE\n${CONSIGNE_APPARENCE(cible.titre, images.length > 0)}` }];
    } else if (mode === "rpg") {
      const ids = (Array.isArray(corps.fiche_ids) ? corps.fiche_ids : []).filter(Boolean).slice(0, 10);
      var cibles = fiches.filter((f) => ids.includes(f.id) && f.categorie === "personnages");
      if (!cibles.length) throw new ErreurIA("Personnage introuvable.", 404);
      if (!(corps.regenerer && profil.role === "admin")) {
        // les personnages déjà faits par l'IA sont gardés ; ceux faits « sans IA » par le site peuvent être améliorés
        const deja = await db(`rpg_persos?select=fiche_id&source=eq.ia&fiche_id=in.(${cibles.map((f) => f.id).join(",")})`).catch(() => []);
        const pris = new Set((deja || []).map((x) => x.fiche_id));
        cibles = cibles.filter((f) => !pris.has(f.id));
        if (!cibles.length) return reponse({ persos: [], restant: null });
      }
      messages = [{
        role: "user",
        content: cibles.map((f) => `# PERSONNAGE : ${f.titre}\n${ficheTexte(f, true, 6000)}`).join("\n\n") + `\n\n# CONSIGNE\n${CONSIGNE_RPG(cibles.map((f) => f.titre))}`,
      }];
    } else if (mode === "roues") {
      cible = fiches.find((x) => x.id === corps.fiche_id);
      if (!cible) throw new ErreurIA("Fiche introuvable.", 404);
      const ex = await db(`roues_perso?fiche_id=eq.${cible.id}&select=nom`).catch(() => []);
      messages = [{
        role: "user",
        content: `${contexteWiki(fiches, moments, { cibleId: cible.id })}\n\n# FICHE DU PERSONNAGE\n${ficheTexte(cible, true, 60000)}\n\n# CONSIGNE\n${CONSIGNE_ROUES(cible.titre, (ex || []).map((r) => r.nom).join(", "))}`,
      }];
    } else if (mode === "creer") {
      const choix = corps.choix && typeof corps.choix === "object" ? corps.choix : {};
      if (!String(choix.race || "").trim()) throw new ErreurIA("Choisis au moins une race.");
      const nomsPris = fiches.filter((x) => x.categorie === "personnages").map((x) => x.titre).slice(0, 400).join(", ");
      messages = [{ role: "user", content: `${contexteWiki(fiches, moments)}\n\n# CONSIGNE\n${CONSIGNE_CREER(choix, nomsPris)}` }];
    } else if (mode === "brouillon") {
      // une fiche citée ([[…]]) mais pas encore écrite : brouillon à partir de tout ce que le wiki en dit
      const titre = String(corps.titre || "").replace(/[\[\]]/g, "").trim().slice(0, 120);
      if (!titre) throw new ErreurIA("Quel titre pour la fiche ?");
      if (fiches.some((f) => normal(f.titre) === normal(titre))) throw new ErreurIA(`La fiche « ${titre} » existe déjà.`);
      const nt = normal(titre), mot = nt.split(" ")[0];
      const citees = fiches.filter((f) => { const t = normal(`${f.resume || ""} ${f.contenu || ""} ${(f.infos || []).map((i) => i && i.valeur).join(" ")}`); return t.includes(nt) || (mot.length > 3 && t.includes(mot)); }).slice(0, 12);
      const source = fiches.find((f) => f.id === corps.source_id);
      messages = [{ role: "user", content: `${contexteWiki(fiches, moments)}\n\n# FICHES QUI PARLENT DE « ${titre} »\n${citees.map((f) => ficheTexte(f, true, 12000)).join("\n\n") || "(aucune autre)"}\n\n# CONSIGNE\nÉcris le BROUILLON de la fiche « ${titre} »${source ? ` (citée dans « ${source.titre} »)` : ""}, qui n'existe pas encore dans le wiki de ${nomMonde}.
- Pars UNIQUEMENT de ce que les fiches disent de « ${titre} » : ne contredis rien, garde chaque détail déjà établi (noms, dates, liens, lieux). Complète le reste avec prudence, dans le ton du monde, sans créer de grands événements nouveaux.
- Choisis la catégorie parmi : ${Object.entries(NOMS_CAT).map(([k, v]) => `${k} (${v})`).join(", ")}.
- Utilise des liens [[Titre]] vers les fiches existantes concernées.
Réponds UNIQUEMENT en JSON : {"categorie":"…","titre":"${titre}","resume":"une phrase","infos":{"Champ":"valeur"},"contenu":"texte en markdown avec ## titres de sections"}` }];
    } else if (mode === "scenario") {
      const mission = String(corps.mission || "").trim().slice(0, 300);
      const rang = String(corps.difficulte || "").trim().slice(0, 20);
      if (!mission || !rang) throw new ErreurIA("Il faut une mission et une difficulté.");
      const equipe = (Array.isArray(corps.personnages) ? corps.personnages : []).slice(0, 12).map((n) => String(n).slice(0, 80));
      messages = [{ role: "user", content: `${contexteWiki(fiches, moments)}\n\n# CONSIGNE\n${CONSIGNE_SCENARIO(mission, rang, String(corps.description || "").slice(0, 200), equipe)}` }];
    } else if (mode === "global") {
      messages = [{ role: "user", content: `${contexteWiki(fiches, moments)}\n\n# CONSIGNE\n${CONSIGNE_GLOBALE}` }];
    } else {
      const question = String(corps.question || "").trim().slice(0, 2000);
      if (!question) throw new ErreurIA("Écris une question.");
      const historique = (Array.isArray(corps.historique) ? corps.historique : []).slice(-8)
        .filter((m) => m && ["user", "assistant"].includes(m.role) && m.content)
        .map((m) => ({ role: m.role, content: String(m.content).slice(0, 6000) }));
      messages = [
        { role: "user", content: `${contexteWiki(fiches, moments)}\n\n# CONSIGNE\nVoici le wiki. Un joueur va te poser des questions sur le lore ou te demander de l'aide pour écrire. Réponds en t'appuyant sur ces fiches.` },
        { role: "assistant", content: "Compris, j'ai lu tout le wiki. Je t'écoute." },
        ...historique,
        { role: "user", content: question },
      ];
    }

    // la préparation du jeu RPG ne compte pas dans la limite du jour
    const compter = mode === "rpg" ? async () => null : await verifierLimite(profil);
    // le nom du monde dans les consignes (« l'archiviste de Veltarion »…)
    const versMonde = (t) => nomMonde === "Aetheria" ? t : String(t).replace(/Aetheria/g, nomMonde);
    const rep = await appelerIA(versMonde(SYSTEME), messages.map((m) => ({ ...m, content: versMonde(m.content) })));
    const texte = rep.texte.trim();
    const restant = await compter();

    if (mode === "corriger") {
      const o = extraireJSON(texte);
      const c = Array.isArray(o) ? o[0] : o;
      if (!c || typeof c.contenu !== "string") throw new ErreurIA("L'IA n'a pas renvoyé de version corrigée lisible. Réessaie.", 502);
      const infos = {};
      for (const [k, v2] of Object.entries(c.infos || {})) if (v2 !== null && v2 !== undefined) infos[String(k).slice(0, 40)] = String(v2).slice(0, 150);
      const liste = (x) => (Array.isArray(x) ? x : []).map((y) => String(y).slice(0, 300)).filter(Boolean).slice(0, 40);
      return reponse({
        correction: { resume: String(c.resume ?? cible.resume ?? "").slice(0, 400), infos, contenu: c.contenu.replace(/\\n/g, "\n").slice(0, 100000),
          changements: liste(c.changements), a_verifier: liste(c.a_verifier) },
        restant, modele: rep.modele,
      });
    }

    if (mode === "apparence") {
      const o = extraireJSON(texte) || {};
      return reponse({ apparence: nettoyerApparence(o), finish: String(o.finish || "").trim().slice(0, 40), restant, modele: rep.modele });
    }
    if (mode === "rpg") {
      let liste = extraireJSON(texte);
      if (!Array.isArray(liste)) liste = liste && Array.isArray(liste.personnages) ? liste.personnages : [liste];
      const norm = (t) => String(t || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").trim();
      const puis = corps.puissances && typeof corps.puissances === "object" ? corps.puissances : {};
      const lignes = cibles.map((f, i) => {
        const p = liste.find((x) => x && norm(x.titre) === norm(f.titre)) || (cibles.length === 1 ? liste[0] : liste[i]) || {};
        const role = ["defenseur", "attaquant", "soutien"].includes(norm(p.role).replace("é", "e")) ? norm(p.role) : norm(p.role).startsWith("def") ? "defenseur" : norm(p.role).startsWith("sou") ? "soutien" : "attaquant";
        return { fiche_id: f.id, role, competences: nettoyerCompetences(p.competences, role), puissance: Math.max(0, Math.min(300, Math.round(Number(puis[f.id]) || 0))), source: "ia", genere_le: new Date().toISOString() };
      });
      await db("rpg_persos?on_conflict=fiche_id", { method: "POST", headers: { Prefer: "resolution=merge-duplicates" }, body: JSON.stringify(lignes) });
      return reponse({ persos: lignes, restant: null, modele: rep.modele });
    }

    if (mode === "roues") {
      const o = extraireJSON(texte);
      const brut = Array.isArray(o) ? { roues: o } : (o || {});
      const roues = (Array.isArray(brut.roues) ? brut.roues : []).slice(0, 5).map((r) => ({
        nom: String(r && r.nom || "Roue").trim().slice(0, 80) || "Roue",
        description: String(r && r.description || "").slice(0, 1000),
        elements: (Array.isArray(r && r.elements) ? r.elements : []).slice(0, 200).map((e) => {
          const x = typeof e === "string" ? { nom: e } : (e || {});
          return { nom: String(x.nom || "").trim().slice(0, 40), effet: String(x.effet || "").slice(0, 700), poids: Math.max(1, Math.min(20, Math.round(Number(x.poids) || 1))) };
        }).filter((e) => e.nom),
      })).filter((r) => r.elements.length >= 2);
      return reponse({ roues, explication: String(brut.explication || "").slice(0, 600), restant, modele: rep.modele });
    }

    if (mode === "creer") {
      const o = extraireJSON(texte);
      const fiche = Array.isArray(o) ? o[0] : o;
      if (!fiche || !fiche.titre) throw new ErreurIA("L'IA n'a pas renvoyé de fiche lisible. Réessaie.", 502);
      const infos = {};
      for (const [k, v2] of Object.entries(fiche.infos || {})) if (v2 !== null && v2 !== undefined && String(v2).trim()) infos[String(k).slice(0, 40)] = String(v2).slice(0, 150);
      return reponse({
        fiche: { titre: String(fiche.titre).slice(0, 120), resume: String(fiche.resume || "").slice(0, 400), infos, contenu: String(fiche.contenu || "").replace(/\\n/g, "\n").slice(0, 30000) },
        restant, modele: rep.modele,
      });
    }

    if (mode === "brouillon") {
      const o = extraireJSON(texte);
      const fiche = Array.isArray(o) ? o[0] : o;
      if (!fiche || !fiche.contenu) throw new ErreurIA("L'IA n'a pas renvoyé de brouillon lisible. Réessaie.", 502);
      const infos = {};
      for (const [k, v2] of Object.entries(fiche.infos || {})) if (v2 !== null && v2 !== undefined && String(v2).trim()) infos[String(k).slice(0, 40)] = String(v2).slice(0, 150);
      return reponse({
        fiche: { categorie: NOMS_CAT[fiche.categorie] ? fiche.categorie : "personnages", titre: String(corps.titre || fiche.titre).replace(/[\[\]]/g, "").trim().slice(0, 120), resume: String(fiche.resume || "").slice(0, 400), infos, contenu: String(fiche.contenu || "").replace(/\\n/g, "\n").slice(0, 30000) },
        restant, modele: rep.modele,
      });
    }

    if (mode === "des") {
      let liste = extraireJSON(texte);
      if (!Array.isArray(liste)) liste = [liste];
      const borneInd = (n) => Math.max(0, Math.min(maxDes, Math.round(Number(n) || 0)));
      const borneBase = (n) => Math.max(0, Math.min(60, Math.round(Number(n) || 0)));
      const norm = (t) => String(t || "").toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").trim();
      const table = {};
      for (const [k, v] of Object.entries(corps.reperes || {})) if (Array.isArray(v) && v.length === 3) table[cleRaceServeur(k)] = v.map((x) => parseInt(x, 10) || 0);
      const T = ["attaque", "defense", "soutien"];
      const lire = (o, t) => (o ? o[t] ?? (t === "defense" ? o["défense"] : undefined) : undefined);
      const propositions = cibles.map((f, i) => {
        const p = liste.find((x) => norm(x.titre) === norm(f.titre)) || (cibles.length === 1 ? liste[0] : liste[i]) || {};
        const cle = cleRaceServeur(p.race);
        const officielle = table[cle];
        const base = {}, individuel = {}, total = {}, palier = {}, raisons = {};
        T.forEach((t, k) => {
          base[t] = officielle ? officielle[k] : borneBase(lire(p.base, t));
          individuel[t] = borneInd(lire(p.individuel, t));
          total[t] = Math.max(0, base[t] + individuel[t]);
          palier[t] = String(lire(p.palier, t) || "").slice(0, 40);
          raisons[t] = String(lire(p.raisons, t) || "").slice(0, 300);
        });
        const unique = (Array.isArray(corps.uniques) ? corps.uniques : ["celesto demoniaque"]).map(cleRaceServeur).includes(cle);
        return { fiche_id: f.id, titre: f.titre, race: officielle ? cle : unique ? cle + " (cas unique)" : (p.race ? String(p.race).slice(0, 60) + " (hors barème)" : "race inconnue"),
          base, individuel, palier, raisons, note: String(p.note || "").slice(0, 300), ...total };
      });
      return reponse({ propositions, restant, modele: rep.modele });
    }

    let analyse = null;
    if (mode !== "question" && mode !== "scenario") {
      const r = await db("analyses_ia", {
        method: "POST",
        headers: { Prefer: "return=representation" },
        body: JSON.stringify({ cible: mode, fiche_id: cible ? cible.id : null, contenu: texte, modele: rep.modele, auteur_id: profil.id }),
      });
      analyse = r && r[0];
    }
    return reponse({ texte, analyse, restant, modele: rep.modele });
  } catch (e) {
    console.error(e);
    return reponse({ erreur: masquerCles(e.message || String(e)) }, e.statut || 500);
  }
});
