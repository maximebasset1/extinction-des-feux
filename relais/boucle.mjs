/* Boucle du direct, lancée par .github/workflows/direct.yml : un tour par minute jusqu'au dernier match du jour (UTC),
   avec le stockage KV du relais lu et écrit par l'API de Cloudflare.
   GitHub lance ses tâches programmées avec des heures de retard, ou pas du tout : un lancement arrivé tôt attend donc le
   match (sans appel à l'API-Football). S'il atteint sa durée maximale avant le dernier match, il annonce `relayer=true`
   et le workflow demande le lancement suivant. */
import { appendFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { tour, aCouvrir, MARGE_SECURITE } from "./relais.js";

const PAS_MS = 60000;
const jourUtc = (t) => new Date(t).toISOString().slice(0, 10);

/* un lancement ; `relayer` : vrai s'il s'arrête à sa durée maximale avec des matchs encore à suivre aujourd'hui */
export async function boucle(env, {
  dureeMaxMs, horloge = Date.now, dormir = (ms) => new Promise((ok) => setTimeout(ok, ms)), journal = console,
}) {
  const debut = horloge();
  let echecs = 0, programmeLu = false, resteASuivre = false;

  // on ne commence pas un tour qui finirait après la limite (appel lent, écriture KV) : marge d'une minute
  while (horloge() - debut < dureeMaxMs - PAS_MS) {
    const depart = horloge();
    let etat;
    try {
      etat = await tour(env, depart);
      echecs = 0;
    } catch (error) {
      // une erreur passagère (API ou KV) n'arrête pas la soirée ; trop d'échecs de suite font échouer le job, donc se voir
      echecs += 1;
      journal.error(new Date(horloge()).toISOString(), "tour en échec", error.cause?.message || error.message);
      if (echecs >= 10) throw new Error("Boucle du direct arrêtée après 10 échecs de suite", { cause: error });
      await dormir(PAS_MS);
      continue;
    }
    const t = horloge(), { actif, minutes } = aCouvrir(etat.matchs || [], t);
    const enJeu = (etat.matchs || []).filter((m) => ["1H", "HT", "2H", "ET", "BT", "P"].includes(m.st)).length;
    journal.log(new Date(t).toISOString(), `matchs ${etat.matchs?.length ?? 0}, en jeu ${enJeu}, suivi ${actif ? "oui" : "non"}, reste ${Math.round(minutes)} min, intervalle ${etat.intervalle_min ?? "-"} min, appels restants ${etat.restant ?? "-"}`);
    // après une erreur au premier appel du jour, l'état est encore celui de la veille : on n'en conclut rien
    if (etat.jour === jourUtc(depart)) {
      programmeLu = true;
      // au plafond du quota, plus aucun appel n'est possible aujourd'hui : attendre ne servirait à rien
      const quotaEpuise = etat.restant != null && etat.restant <= MARGE_SECURITE;
      // `relire` : le score final d'un match sorti du direct est relu au tour suivant
      resteASuivre = !quotaEpuise && (actif || minutes > 0 || etat.relire === true);
      if (!resteASuivre) break;
    }
    await dormir(PAS_MS);
  }
  if (!programmeLu) throw new Error("Boucle du direct : programme du jour jamais lu");
  journal.log(resteASuivre ? "Durée maximale atteinte, des matchs restent à suivre : au lancement suivant." : "Fin de la boucle du direct.");
  return { relayer: resteASuivre };
}

/* même interface que le stockage KV vu depuis un Worker (get en JSON, put d'une chaîne), par l'API de Cloudflare */
function stockageCloudflare({ CLOUDFLARE_API_TOKEN: jeton, CLOUDFLARE_ACCOUNT_ID: compte, KV_ID: kv }) {
  const base = `https://api.cloudflare.com/client/v4/accounts/${compte}/storage/kv/namespaces/${kv}/values`;
  const auth = { Authorization: `Bearer ${jeton}` };
  return {
    async get(cle) {
      const r = await fetch(`${base}/${encodeURIComponent(cle)}`, { headers: auth });
      if (r.status === 404) return null;
      if (!r.ok) throw new Error(`lecture KV ${cle} : ${r.status}`);
      return r.json();
    },
    async put(cle, valeur) {
      const r = await fetch(`${base}/${encodeURIComponent(cle)}`, { method: "PUT", headers: { ...auth, "content-type": "text/plain" }, body: valeur });
      if (!r.ok) throw new Error(`écriture KV ${cle} : ${r.status}`);
    },
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID, KV_ID, API_FOOTBALL_KEY } = process.env;
  for (const [nom, v] of Object.entries({ CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID, KV_ID, API_FOOTBALL_KEY })) {
    if (!v) throw new Error(`variable manquante : ${nom}`);
  }
  // arrêt propre à 5 h 30 au plus, loin des 6 h d'un job GitHub
  const dureeMaxMs = Number(process.env.DUREE_MAX_MIN || 330) * 60000;
  const { relayer } = await boucle({ DIRECT: stockageCloudflare(process.env), API_FOOTBALL_KEY }, { dureeMaxMs });
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `relayer=${relayer}\n`);
}
