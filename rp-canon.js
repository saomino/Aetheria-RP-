// ============================================================
//  GARDIEN DU CANON — côté Discord
//  1. Un message RP qui contredit la fiche du personnage (race, apparence, arme, pouvoirs, liens,
//     lieu, mort…) est signalé, avec ce que dit la fiche. Rien n'est supprimé.
//  2. Les nouveaux problèmes trouvés sur le site (table « coherence ») sont annoncés dans un salon.
//  Commandes :
//    !canon Shen              → ce que le canon sait de Shen (faits de sa fiche)
//    !canon salon #salon      → MJ : salon des alertes du site · !canon salon off
//    !canon rp on / off       → MJ : vérifier (ou non) le RP par rapport aux fiches
// ============================================================
import { serveur, sauver, estAdmin } from "./rp-outils.js";
import * as site from "./rp-site.js";
import * as ia from "./rp-ia.js";

const N = (x) => site.normal(String(x || ""));
const reglages = (g) => { const s = serveur(g); s.canon = s.canon || {}; return s.canon; };
const rpActif = (g) => reglages(g).rp !== false;

// ---------- lecture Supabase (clé publique du site, lecture seule) ----------
async function lire(table, requete) {
  const R = await site.chargerReglages();
  const r = await fetch(`${R.url}/rest/v1/${table}?${requete}`, { signal: AbortSignal.timeout(12000), headers: { apikey: R.cle, Authorization: `Bearer ${R.cle}` } });
  if (!r.ok) throw new Error(`${table} : ${r.status}`);
  return r.json();
}
const cacheFaits = new Map();
async function faitsDe(ficheId, frais = false) {
  const c = cacheFaits.get(ficheId);
  if (!frais && c && Date.now() - c.t < 3 * 60 * 1000) return c.l;
  const l = await lire("canon_faits", `fiche_id=eq.${ficheId}&select=sujet,relation,valeur,extrait&limit=80`).catch(() => []);
  cacheFaits.set(ficheId, { t: Date.now(), l });
  return l;
}

// ============================================================
//  1. LE RP CONTRE LA FICHE
// ============================================================
const dernier = new Map();      // personnage → dernière vérification (limite de coût)
const parHeure = new Map();     // serveur → [horodatages]
const SIGNES = /\b(sort|d[ée]gain|brandi|saisi|frapp|lance|invoqu|incant|pouvoir|magie|sort\b|transform|aile|queue|corne|yeux|cheveux|peau|taille|race|elfe|nain|humain|d[ée]mon|ange|dragon|vampire|loup|fr[eè]re|s[oœ]ur|p[eè]re|m[eè]re|fils|fille|mari|femme|ma[iî]tre|[ée]l[eè]ve|ami|ennemi|n[ée] [àa]|vient de|originaire|ma ville|mon village|mon clan|ma famille|mort|ressuscit|bras|jambe|cicatrice|[ée]p[ée]e|lance|arc|dague|hache|marteau|b[aâ]ton|faux|bouclier|armure|grimoire|eventail|[ée]ventail|katana|sabre|griffe|croc)/i;

async function surveiller(message) {
  const g = message.guild && message.guild.id; if (!g) return;
  demarrer(message.client);
  if (!rpActif(g)) return;
  const texte = String(message.content || "").trim();
  if (texte.length < 10 || texte.startsWith("!") || !SIGNES.test(texte)) return;
  const pnj = await import("./rp-pnj.js").catch(() => null);
  if (pnj && pnj.estHorsRP && pnj.estHorsRP(texte)) return;
  if (pnj && pnj.estSalonDiscussion && pnj.estSalonDiscussion(message.channel) && !message.webhookId) return;
  const nom = message.webhookId ? message.author.username : (message.member && message.member.displayName) || message.author.username;
  const fiche = await site.ficheParNom(nom, ["personnages"]).catch(() => null);
  if (!fiche) return;
  // limite : 1 vérification par personnage toutes les 2 minutes, 40 par heure et par serveur
  const k = g + ":" + fiche.id, now = Date.now();
  if (now - (dernier.get(k) || 0) < 120000) return;
  const h = (parHeure.get(g) || []).filter((t) => now - t < 3600000);
  if (h.length >= 40) return;
  dernier.set(k, now); h.push(now); parHeure.set(g, h);

  const faits = await faitsDe(fiche.id);
  const contenu = await Promise.resolve(site.contenuDe ? site.contenuDe(fiche) : "").catch(() => "");
  const ficheTxt = site.court(`${fiche.resume || ""}\n${(fiche.infos || []).map((i) => i && `${i.cle} : ${i.valeur}`).filter(Boolean).join("\n")}\n${contenu || ""}`, 5000);
  if (!faits.length && ficheTxt.length < 80) return;
  const sys = `Tu es le gardien du canon d'un jeu de rôle Discord. On te donne la FICHE du personnage « ${fiche.titre} » (et les faits sûrs tirés de sa fiche), puis UN message RP qu'il vient d'écrire.
Relève UNIQUEMENT les contradictions CLAIRES entre le message et la fiche : race ou espèce, apparence physique durable (couleur des yeux, cicatrice, membre perdu…), arme ou style de combat que la fiche exclut, pouvoir que la fiche ne lui donne pas ou lui interdit, lien familial ou relation contredit, origine ou lieu de vie contredit, personnage mort qui agit, âge impossible.
Ce n'est PAS une contradiction : un détail que la fiche ne mentionne pas, un objet ramassé ou prêté dans la scène, une émotion, un mensonge du personnage, un rêve, un souvenir, une métaphore, un changement de tenue, un déguisement, une évolution expliquée dans le message.
Dans le doute, ne signale rien. Réponds {"contradictions":[{"message":"ce que dit le message (court)","fiche":"ce que dit la fiche (court)"}]} — liste vide le plus souvent.`;
  const txt = `FAITS SÛRS DE LA FICHE :\n${faits.map((x) => `- ${x.sujet} | ${x.relation} | ${x.valeur}`).join("\n") || "(pas encore extraits)"}\n\nFICHE :\n${ficheTxt}\n\nMESSAGE RP :\n${texte.slice(0, 1500)}`;
  const r = await ia.demanderJSON(sys, txt, { leger: true, temperature: 0.1 }).catch(() => null);
  const l = (r && Array.isArray(r.contradictions) ? r.contradictions : []).filter((x) => x && x.message && x.fiche).slice(0, 3);
  if (!l.length) return;
  const lien = site.lienFiche ? site.lienFiche(fiche) : null;
  await message.reply({
    content: `📜 **Canon — ${fiche.titre}**\n${l.map((x) => `⚠️ ${x.message} — *la fiche dit : ${x.fiche}*`).join("\n")}${lien ? `\n[Voir la fiche](<${lien}>)` : ""}\n-# Simple signalement : le MJ décide. \`!canon rp off\` pour désactiver.`.slice(0, 1990),
    allowedMentions: { repliedUser: false },
  }).catch(() => {});
}

// ============================================================
//  2. ALERTES DU SITE DANS UN SALON
// ============================================================
let client = null, minuteur = null;
const GRAV = { contradiction: "🔴 Contradiction", risque: "🟠 À vérifier" };
async function tourAlertes() {
  if (!client) return;
  for (const [g] of client.guilds.cache) {
    const c = reglages(g); if (!c.salon) continue;
    const salon = client.channels.cache.get(c.salon); if (!salon) continue;
    try {
      const depuis = c.vu || new Date(Date.now() - 3600000).toISOString();
      const l = await lire("coherence", `cree_le=gt.${encodeURIComponent(depuis)}&statut=eq.ouvert&gravite=neq.suggestion${c.monde ? `&monde=eq.${encodeURIComponent(c.monde)}` : ""}&order=cree_le.asc&limit=25&select=fiche_id,gravite,titre,detail,cree_le`);
      if (!l.length) continue;
      c.vu = l[l.length - 1].cree_le; sauver();
      const ids = [...new Set(l.map((x) => x.fiche_id))];
      const fiches = await lire("fiches", `id=in.(${ids.join(",")})&select=id,titre,categorie,auteur_id`).catch(() => []);
      const auteurs = await lire("profils", `id=in.(${[...new Set(fiches.map((f) => f.auteur_id).filter(Boolean))].join(",") || "00000000-0000-0000-0000-000000000000"})&select=id,pseudo`).catch(() => []);
      const parFiche = new Map(); for (const x of l) (parFiche.get(x.fiche_id) || parFiche.set(x.fiche_id, []).get(x.fiche_id)).push(x);
      for (const [fid, ps] of parFiche) {
        const f = fiches.find((x) => x.id === fid); if (!f) continue;
        const a = auteurs.find((x) => x.id === f.auteur_id), lien = site.lienFiche ? site.lienFiche(f) : null;
        await salon.send(`🔎 **Cohérence — ${lien ? `[${f.titre}](${lien})` : f.titre}**${a ? ` · auteur : **${a.pseudo}**` : ""}\n${ps.slice(0, 5).map((p) => `${GRAV[p.gravite] || "•"} : ${String(p.titre).replace(/\[\[|\]\]/g, "")}`).join("\n")}${ps.length > 5 ? `\n… et ${ps.length - 5} autre(s)` : ""}`.slice(0, 1990)).catch(() => {});
      }
    } catch (e) { console.error("[RP] canon alertes :", e.message); }
  }
}
function demarrer(c) { if (minuteur || !c) return; client = c; minuteur = setInterval(tourAlertes, 10 * 60 * 1000); setTimeout(tourAlertes, 30000); }

// ============================================================
//  COMMANDES
// ============================================================
async function commande(message, texte) {
  demarrer(message.client);
  const g = message.guild.id, t = String(texte || "").trim(), c = reglages(g), admin = estAdmin(message.member);
  const salon = t.match(/^salon\s+(?:<#(\d+)>|(off|aucun))$/i);
  if (salon) {
    if (!admin) return message.reply("Seuls les admins (MJ) peuvent régler le salon des alertes.");
    if (salon[2]) { delete c.salon; sauver(); return message.reply("🔕 Plus d'alertes de cohérence du site dans Discord."); }
    c.salon = salon[1]; c.vu = new Date().toISOString();
    try { c.monde = site.mondeActuel ? site.mondeActuel() : undefined; } catch (_) {}
    sauver();
    return message.reply(`🔔 Les nouveaux problèmes de cohérence trouvés sur le site seront annoncés dans <#${salon[1]}> (vérification toutes les 10 minutes).`);
  }
  const rp = t.match(/^rp\s+(on|off|oui|non)$/i);
  if (rp) {
    if (!admin) return message.reply("Seuls les admins (MJ) peuvent régler la vérification du RP.");
    c.rp = /^(on|oui)$/i.test(rp[1]); sauver();
    return message.reply(c.rp ? "📜 Les messages RP qui contredisent une fiche seront signalés." : "💤 Le RP n'est plus comparé aux fiches.");
  }
  if (!t) return message.reply(`📜 **Gardien du canon**\n• Vérification du RP : **${rpActif(g) ? "active" : "désactivée"}**\n• Salon des alertes du site : ${c.salon ? `<#${c.salon}>` : "aucun"}\n\`!canon Shen\` — ce que le canon sait d'un personnage\n*MJ :* \`!canon salon #salon\` · \`!canon salon off\` · \`!canon rp on/off\``);
  const fiche = await site.ficheParNom(t).catch(() => null);
  if (!fiche) return message.reply(`Je ne trouve pas de fiche « ${t} ».`);
  const faits = await faitsDe(fiche.id, true); // toujours la dernière version du site
  if (!faits.length) return message.reply(`📜 **${fiche.titre}** : pas encore de faits dans le canon (la fiche doit être vérifiée sur le site, dans Gardien du canon).`);
  const lien = site.lienFiche ? site.lienFiche(fiche) : null;
  // regroupé par personne / sujet : d'abord la fiche elle-même, puis son entourage
  const groupes = new Map();
  for (const x of faits) { const k = N(x.sujet) === N(fiche.titre) ? fiche.titre : x.sujet; (groupes.get(k) || groupes.set(k, []).get(k)).push(x); }
  const ordre = [fiche.titre, ...[...groupes.keys()].filter((k) => k !== fiche.titre)];
  const mot = (r) => r.replace(/_/g, " ").replace(/^lieu naissance$/, "né à").replace(/^parent de$/, "parent de").replace(/^frere soeur de$/, "frère/sœur de").replace(/^epoux de$/, "époux de").replace(/^metier$/, "métier").replace(/^element$/, "élément");
  const lignes = ordre.filter((k) => groupes.has(k)).map((k) => `**${k}**\n${groupes.get(k).map((x) => `• ${mot(x.relation)} : ${x.valeur}`).join("\n")}`);
  return message.reply(`📜 **Canon — ${fiche.titre}**${lien ? ` · [fiche](<${lien}>)` : ""} · ${faits.length} faits\n\n${lignes.join("\n\n")}`.slice(0, 1990));
}

export { surveiller, commande, demarrer };
