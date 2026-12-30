/**
 * Automatinis Vilniaus renginių rinkėjas ir AI kategorizuotojas („Ką šiandien?“)
 * Reikalavimai: Node.js 20+ (nenaudoja jokių išorinių npm paketų) ir GEMINI_API_KEY
 *
 * Paleidimas lokaliai:
 *   GEMINI_API_KEY="tavo-raktas" node scrape_events.mjs
 */

import fs from "node:fs/promises";
import path from "node:path";

const GEMINI_API_KEY = process.env.GEMINI_API_KEY;
const GEMINI_MODEL = "gemini-2.5-flash";
const OUTPUT_FILE = path.resolve("events.json");

// Šaltiniai, iš kurių renkame Vilniaus renginius
const SOURCES = [
  {
    name: "mzirafos.lt",
    url: "https://www.mzirafos.lt/renginiai-vilniuje-kas-vyksta/"
  },
  {
    name: "kakava.lt",
    url: "https://kakava.lt/renginiai/vilnius"
  },
  {
    name: "bilietai.lt",
    url: "https://www.bilietai.lt/lit/renginiai/vilnius/"
  }
];

const LT_SHORT_MONTHS = [
  "sau.", "vas.", "kov.", "bal.", "geg.", "bir.",
  "lie.", "rgp.", "rgs.", "spl.", "lap.", "gr."
];

// Dabartinė data Vilniaus laiko juostoje (YYYY-MM-DD)
function getVilniusTodayIso() {
  return new Intl.DateTimeFormat("sv-SE", {
    timeZone: "Europe/Vilnius"
  }).format(new Date());
}

// Paprastas stabilus skaitinis ID pagal pavadinimą ir pirmą datą (kad neišsibarstytų išsaugotos širdelės)
function createStableId(title, firstDate) {
  const input = `${title.toLowerCase().trim()}|${firstDate}`;
  let hash = 2166136261;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return Math.abs(hash % 900000000) + 1000;
}

// Ištraukiame struktūrizuotus Schema.org JSON-LD renginius (jei svetainė juos pateikia)
function extractJsonLd(html) {
  const matches = [...html.matchAll(/<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)];
  const found = [];
  for (const m of matches) {
    try {
      const parsed = JSON.parse(m[1].trim());
      found.push(parsed);
    } catch {
      // Ignoruojame netvarkingą JSON-LD
    }
  }
  return found.length ? JSON.stringify(found).slice(0, 20000) : "";
}

// Išvalome HTML iki trumpo, AI lengvai skaitomo teksto su nuorodomis
function extractCleanText(html) {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<svg[\s\S]*?<\/svg>/gi, " ")
    .replace(/<nav[\s\S]*?<\/nav>/gi, " ")
    .replace(/<footer[\s\S]*?<\/footer>/gi, " ")
    .replace(/<a[^>]+href=["'](https?:\/\/[^"']+|\/[^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi, "$2 ($1) ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 26000);
}

// Parsisiunčiame vieną svetainę su realistiškomis naršyklės antraštėmis
async function fetchSource(source) {
  try {
    const res = await fetch(source.url, {
      headers: {
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
        "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "Accept-Language": "lt-LT,lt;q=0.9,en;q=0.7"
      },
      signal: AbortSignal.timeout(20000)
    });

    if (!res.ok) {
      console.warn(`[${source.name}] HTTP ${res.status} – praleidžiama.`);
      return null;
    }

    const html = await res.text();
    return {
      ...source,
      jsonLd: extractJsonLd(html),
      cleanText: extractCleanText(html)
    };
  } catch (err) {
    console.warn(`[${source.name}] Nepavyko nuskaityti:`, err.message);
    return null;
  }
}

// Kviečiame Gemini 2.5 Flash, kad ištrauktų ir suklasifikuotų Vilniaus renginius
async function extractEventsWithGemini(sourceData, todayIso) {
  const prompt = `
Šiandienos data Vilniuje: ${todayIso}.
Tavo užduotis – iš žemiau pateikto svetainės "${sourceData.name}" (${sourceData.url}) turinio ištraukti tikrus, artėjančius renginius VILNIUJE (nuo ${todayIso} ir 14 dienų į priekį).

Grąžink TIK validų JSON objektą su raktu "events" (masyvas). Kiekvienas renginys PRIVALO turėti šiuos laukus:
- "title": string (trumpas renginio pavadinimas lietuviškai)
- "description": string (labai trumpas 1 sakinio aprašymas lietuviškai, iki 90 simbolių)
- "dates": string[] (tikslios ISO datos "YYYY-MM-DD", tik >= ${todayIso})
- "orbTime": string (pradžios laikas "HH:MM", jei nežinomas – "18:00")
- "venue": string (vieta ir/arba adresas Vilniuje)
- "price": string (pvz., "Nemokamai", "Nuo 15 €", arba "Nenurodyta")
- "url": string (pilna nuoroda į renginį su https://, jei yra; jei nėra – "${sourceData.url}")
- "energy": string[] (1 arba 2 reikšmės TIK iš: "prasiblaskyti", "issikrauti", "suzinoti", "pabuti")
- "company": string[] (1–3 reikšmės TIK iš: "vienas", "draugai", "vaikai")

Klasifikavimo taisyklės:
- "prasiblaskyti": komedija, lengvi koncertai, klubai, stand-up, pramogos
- "issikrauti": vakarėliai, šokiai, rokas, sportas, aktyvus judėjimas
- "suzinoti": ekskursijos, dirbtuvės, paskaitos, edukacijos, degustacijos
- "pabuti": parodos, muziejai, teatras, klasikinė muzika, kinas, ramus laikas
- Jei renginys aiškiai skirtas šeimoms/vaikams, įtrauk "vaikai" į "company".
- Neprigalvok renginių, kurių nėra tekste. Jei renginių nerandi, grąžink {"events": []}.

JSON-LD DUOMENYS:
${sourceData.jsonLd || "(nėra)"}

PUSLAPIO TEKSTAS:
${sourceData.cleanText}
`;

  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent?key=${GEMINI_API_KEY}`;

  const res = await fetch(endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      contents: [{ parts: [{ text: prompt }] }],
      generationConfig: {
        temperature: 0.1,
        responseMimeType: "application/json"
      }
    }),
    signal: AbortSignal.timeout(45000)
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Gemini API klaida (${res.status}): ${errText.slice(0, 300)}`);
  }

  const data = await res.json();
  const rawText = data?.candidates?.[0]?.content?.parts?.[0]?.text || '{"events":[]}';
  const parsed = JSON.parse(rawText);
  return Array.isArray(parsed.events) ? parsed.events : [];
}

// Normalizuojame ir suformuojame trūkstamus UI laukus (orbDay, dateText, id)
function normalizeEvent(raw, sourceUrl, todayIso) {
  const validEnergy = new Set(["prasiblaskyti", "issikrauti", "suzinoti", "pabuti"]);
  const validCompany = new Set(["vienas", "draugai", "vaikai"]);

  const dates = (Array.isArray(raw.dates) ? raw.dates : [])
    .filter(d => /^\d{4}-\d{2}-\d{2}$/.test(d) && d >= todayIso)
    .sort();

  if (!raw.title || dates.length === 0) return null;

  const first = dates[0];
  const last = dates[dates.length - 1];
  const [, m1, d1] = first.split("-").map(Number);
  const [, , d2] = last.split("-").map(Number);

  const orbDay = dates.length > 1 && d1 !== d2 ? `${d1}–${d2}` : `${d1} d.`;
  const dateText = dates.length > 1 && d1 !== d2
    ? `${LT_SHORT_MONTHS[m1 - 1]} ${d1}–${d2} d.`
    : `${LT_SHORT_MONTHS[m1 - 1]} ${d1} d.`;

  const energy = (Array.isArray(raw.energy) ? raw.energy : []).filter(e => validEnergy.has(e));
  const company = (Array.isArray(raw.company) ? raw.company : []).filter(c => validCompany.has(c));

  const orbTime = typeof raw.orbTime === "string" && /^\d{1,2}:\d{2}/.test(raw.orbTime.trim())
    ? raw.orbTime.trim().slice(0, 5)
    : "18:00";

  let url = typeof raw.url === "string" && raw.url.startsWith("http") ? raw.url.trim() : sourceUrl;

  return {
    id: createStableId(raw.title, first),
    title: String(raw.title).trim(),
    description: String(raw.description || "Renginys Vilniuje.").trim(),
    dates,
    dateText,
    orbDay,
    orbTime,
    timeText: orbTime,
    venue: String(raw.venue || "Vilnius").trim(),
    price: String(raw.price || "Nenurodyta").trim(),
    url,
    energy: energy.length ? energy : ["pabuti"],
    company: company.length ? company : ["vienas", "draugai"]
  };
}

// Nuskaitome esamą events.json, kad išsaugotume dar nepasibaigusius renginius
async function loadExistingEvents(todayIso) {
  try {
    const raw = await fs.readFile(OUTPUT_FILE, "utf8");
    const parsed = JSON.parse(raw);
    const list = Array.isArray(parsed) ? parsed : (parsed.events || []);
    return list.filter(ev => Array.isArray(ev.dates) && ev.dates.some(d => d >= todayIso));
  } catch {
    return [];
  }
}

async function main() {
  if (!GEMINI_API_KEY) {
    console.error("Klaida: nenustatytas GEMINI_API_KEY aplinkos kintamasis.");
    process.exit(1);
  }

  const todayIso = getVilniusTodayIso();
  console.log(`Pradedamas renginių atnaujinimas (${todayIso})...`);

  const existingEvents = await loadExistingEvents(todayIso);
  const fetchedSources = (await Promise.all(SOURCES.map(fetchSource))).filter(Boolean);

  const freshEvents = [];
  for (const src of fetchedSources) {
    try {
      console.log(`Analizuojamas šaltinis: ${src.name}...`);
      const extracted = await extractEventsWithGemini(src, todayIso);
      const normalized = extracted
        .map(item => normalizeEvent(item, src.url, todayIso))
        .filter(Boolean);
      console.log(`[${src.name}] Rasta tinkamų renginių: ${normalized.length}`);
      freshEvents.push(...normalized);
    } catch (err) {
      console.warn(`[${src.name}] AI analizės klaida:`, err.message);
    }
  }

  // Sujungiame ir pašaliname dublikatus pagal ID (naujesni duomenys turi pirmenybę)
  const mergedMap = new Map();
  for (const ev of existingEvents) {
    mergedMap.set(ev.id, ev);
  }
  for (const ev of freshEvents) {
    mergedMap.set(ev.id, ev);
  }

  const finalEvents = [...mergedMap.values()].sort((a, b) => {
    const dateCmp = (a.dates[0] || "").localeCompare(b.dates[0] || "");
    return dateCmp !== 0 ? dateCmp : (a.orbTime || "").localeCompare(b.orbTime || "");
  });

  const payload = {
    updatedAt: new Date().toISOString(),
    count: finalEvents.length,
    events: finalEvents
  };

  await fs.writeFile(OUTPUT_FILE, JSON.stringify(payload, null, 2) + "\n", "utf8");
  console.log(`Sėkmingai išsaugota ${finalEvents.length} renginių į events.json.`);
}

main().catch(err => {
  console.error("Kritinė klaida:", err);
  process.exit(1);
});