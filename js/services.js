import { DATE_UTILS } from './utils.js';

// ==========================================
// SERVICES & LOGIQUE MÉTIER (dates hégiriennes, prières, jours particuliers, API)
// ==========================================

const HIJRI_CACHE = new Map();

/**
 * Jours vertueux d'un jour précis (mois hégirien → jour → libellé), écrits dans la case comme l'Aïd :
 * ʿArafa (Muslim 1162), ʿĀshūrāʾ (Muslim 1162). Le début du Ramadan n'a pas de libellé : le nom du mois est déjà
 * écrit à côté du croissant (voir isRamadanStart).
 */
const VIRTUOUS_DAYS = {
    'Dhūl-Ḥijjah': { 9: 'Jour de ʿArafa' },
    Muḥarram: { 10: 'ʿĀshūrāʾ' }
};
// Aïds (mois hégirien → jour → libellé)
const EID_NAMES = { Shawwāl: { 1: 'Eid-ul-Fitr' }, 'Dhūl-Ḥijjah': { 10: 'Eid-ul-Adha' } };

const CACHE_KEY = 'ami_calendar_cache_v2'; // v2 : vacances normalisées (doublons, ponts)
// Décalages hégiriens par période (YYYY-MM-DD), à ajuster selon les dates annoncées par les imams
const HIJRI_OFFSETS = [
    { start: '2026-02-01', end: '2026-03-19', offset: 0 }, // Ramadan 2026 (Début 18 Fév)
    { start: '2026-03-20', end: '2026-12-31', offset: 0 } // Eid 2026 (20 Mars)
];

// Calcul Adhan (secours si le CSV est indisponible) et cache des vacances scolaires
let adhanCoords = null;
let adhanParams = null;
let parsedHolidaysCache = null;

// Noms d'usage des jours fériés (l'API renvoie les libellés légaux, souvent la date elle-même : « 1er mai »)
const HOLIDAY_NAMES = {
    '1er janvier': "Jour de l'An",
    '1er mai': 'Fête du Travail',
    '8 mai': 'Victoire 1945',
    '14 juillet': 'Fête nationale',
    '11 novembre': 'Armistice 1918',
    'Jour de Noël': 'Noël'
};

// Horaires de prière officiels (data/prayer_times.csv), indexés par "MM-JJ", en heure d'hiver
let prayerTimesTable = null;
const PRAYER_KEYS = ['fajr', 'sunrise', 'dhuhr', 'asr', 'maghrib', 'isha'];

/**
 * Charge le fichier générique des horaires de prière (indépendant de l'année).
 * Format : Mois;Jour;Fajr;Shuruq;Dhuhr;Asr;Maghrib;Isha — heures en heure d'hiver (UTC+1).
 * En cas d'échec, getPrayerTimesSafe se rabat sur le calcul Adhan.
 */
export async function loadPrayerTimes() {
    try {
        const response = await fetch('data/prayer_times.csv');
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const table = new Map();
        const toMinutes = (t) => {
            const [h, m] = t.split(':').map(Number);
            return h * 60 + m;
        };
        let prevDhuhr = null;
        let inSummer = false;
        for (const line of (await response.text()).split(/\r?\n/)) {
            const cols = line.split(/[;,\t]/).map((c) => c.trim());
            if (cols.length < 8 || !/^\d{1,2}$/.test(cols[0]) || !/^\d{1,2}$/.test(cols[1])) continue;
            const key = `${cols[0].padStart(2, '0')}-${cols[1].padStart(2, '0')}`;
            let times = cols.slice(2, 8);

            // Si le fichier inclut déjà l'heure d'été (saut d'~1h sur Dhuhr, qui varie de < 1 min/jour),
            // on ramène ces jours en heure d'hiver : le décalage est réappliqué selon l'année affichée.
            const dhuhr = toMinutes(times[2]);
            if (prevDhuhr !== null) {
                if (dhuhr - prevDhuhr >= 45) inSummer = true;
                else if (dhuhr - prevDhuhr <= -45) inSummer = false;
            }
            prevDhuhr = dhuhr;
            if (inSummer) times = times.map((t) => shiftTime(t, -60));

            table.set(key, times);
        }
        // Années bissextiles : à défaut de ligne dédiée, le 29/02 est lissé à mi-chemin entre le 28/02 et le 01/03
        const feb28 = table.get('02-28');
        if (feb28 && !table.has('02-29')) {
            const mar1 = table.get('03-01') ?? feb28;
            const halfway = feb28.map((t, i) => shiftTime(t, Math.round((toMinutes(mar1[i]) - toMinutes(t)) / 2)));
            table.set('02-29', halfway);
        }
        prayerTimesTable = table;
    } catch (e) {
        console.warn('⚠️ Horaires CSV indisponibles, calcul Adhan utilisé :', e);
    }
}

/** Ajoute des minutes à une heure "HH:MM" */
export function shiftTime(time, minutes) {
    const [h, m] = time.split(':').map(Number);
    if (isNaN(h) || isNaN(m)) return '--:--';
    const total = (h * 60 + m + minutes + 1440) % 1440;
    return `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
}

/**
 * Initialise la librairie Adhan avec la configuration globale définie dans config.js.
 */
export function initAdhan() {
    if (typeof adhan === 'undefined') return;
    if (typeof CONFIG === 'undefined' || !CONFIG) return;

    // Évite de réinitialiser si déjà fait
    if (adhanCoords && adhanParams) return;

    adhanCoords = new adhan.Coordinates(CONFIG.lat, CONFIG.lng);
    adhanParams = (adhan.CalculationMethod[CONFIG.method] ?? adhan.CalculationMethod.MuslimWorldLeague)();
    adhanParams.madhab = CONFIG.asrMethod === 'Hanafi' ? adhan.Madhab.Hanafi : adhan.Madhab.Shafi;
    adhanParams.fajrAngle = 18;
    adhanParams.ishaAngle = 18;
    // Pour gérer l'été
    adhanParams.highLatitudeRule = adhan.HighLatitudeRule.SeventhOfTheNight;
    Object.assign(adhanParams.adjustments, CONFIG.adjustments);
}

/**
 * Calcule les horaires de prière pour une date donnée.
 * @param {Date} date - La date pour laquelle calculer les horaires.
 */
export function getPrayerTimesSafe(date) {
    const row = prayerTimesTable?.get(DATE_UTILS.format(date).slice(5));
    if (row) {
        const offset = DATE_UTILS.isSummerTime(date) ? 60 : 0;
        return Object.fromEntries(PRAYER_KEYS.map((key, i) => [key, shiftTime(row[i], offset)]));
    }

    if (!adhanCoords || !adhanParams) return Object.fromEntries(PRAYER_KEYS.map((key) => [key, '--:--']));

    const pTimes = new adhan.PrayerTimes(adhanCoords, date, adhanParams);
    const format = (t) => (t && !isNaN(t.getTime()) ? `${String(t.getHours()).padStart(2, '0')}:${String(t.getMinutes()).padStart(2, '0')}` : '--:--');
    return Object.fromEntries(PRAYER_KEYS.map((key) => [key, format(pTimes[key])]));
}

/**
 * Convertit une date grégorienne en date hégirienne avec gestion d'erreurs.
 * Utilise un cache pour les performances.
 * @param {Date} date
 */
export function getHijriDateSafe(date) {
    const timeKey = date.getTime();
    // Optimisation : Utilisation du cache pour éviter de recalculer la date hégirienne (coûteux)
    if (HIJRI_CACHE.has(timeKey)) return HIJRI_CACHE.get(timeKey);

    try {
        // Décalage éventuel de la période (HIJRI_OFFSETS)
        const dateISO = DATE_UTILS.toParisISO(date);
        const offset = HIJRI_OFFSETS.find((c) => dateISO >= c.start && dateISO <= c.end)?.offset ?? 0;
        const adjustedDate = new Date(date);
        adjustedDate.setDate(adjustedDate.getDate() + offset);

        const h = DATE_UTILS.toHijriUmmAlQura(adjustedDate);
        const { ar, std, ta } = DATE_UTILS.getHijriNames(h.month);
        const day = String(h.day);
        const year = String(h.year);

        // monthNameFR : translittération standard (Ramaḍān, Shawwāl…), seule clé de comparaison fiable entre navigateurs
        const result = { day, monthNameFR: std, monthNameShort: std, monthNameAR: ar, monthNameTA: ta, year, yearAr: DATE_UTILS.toArabicDigits(year) };
        HIJRI_CACHE.set(timeKey, result);
        return result;
    } catch {
        return { day: '?', monthNameFR: '', monthNameShort: '', monthNameAR: '', monthNameTA: '', year: '', yearAr: '' };
    }
}

/**
 * Détermine les événements spéciaux pour une journée donnée.
 * @param {Date} date
 * @param {Object} hijri
 */
export function getDayInfo(date, hijri) {
    const info = {
        isHoliday: false,
        isPublicHoliday: false,
        labels: [], // [{ text, type: 'eid' | 'virtuous' | 'public' | 'dst' }], tous affichés dans la case
        isNewMoon: false,
        isEid: false,
        isRamadanStart: false,
        isDST: false
    };
    if (typeof CONFIG === 'undefined' || !CONFIG) return info;

    // 1. Vacances scolaires (cache des périodes calculé une fois)
    if (!parsedHolidaysCache && CONFIG.schoolHolidays) {
        parsedHolidaysCache = CONFIG.schoolHolidays.map((p) => {
            const start = new Date(p.start);
            start.setHours(0, 0, 0, 0);
            const end = new Date(p.end);
            end.setHours(23, 59, 59, 999);
            return { start: start.getTime(), end: end.getTime(), name: p.name };
        });
    }

    const t = date.getTime();
    if (parsedHolidaysCache) {
        for (const p of parsedHolidaysCache) {
            if (t >= p.start && t <= p.end) {
                info.isHoliday = true;
                info.holidayName = p.name;
                break;
            }
        }
    }

    // 2. Jours fériés
    const holiday = CONFIG.publicHolidays?.[DATE_UTILS.format(date)];
    if (holiday) {
        info.isPublicHoliday = true;
        info.labels.push({ text: HOLIDAY_NAMES[holiday] || holiday, type: 'public' });
    }

    // 3. Changement d'heure (derniers dimanches de mars et d'octobre)
    const dst = DATE_UTILS.dstChange(date);
    if (dst) {
        info.isDST = true;
        info.dstType = dst;
        info.labels.push({ text: dst === 'summer' ? "Heure d'été\u00a0+1\u00a0h" : "Heure d'hiver\u00a0−1\u00a0h", type: 'dst' });
    }

    // 4. Nouveau mois hégirien et Aïds
    const hDay = parseInt(hijri.day, 10);
    if (hDay === 1) {
        info.isNewMoon = true;
        if (hijri.monthNameFR === 'Ramaḍān') info.isRamadanStart = true;
    }
    const eidName = EID_NAMES[hijri.monthNameFR]?.[hDay];
    if (eidName) {
        info.isEid = true;
        info.eidName = eidName;
        info.labels.unshift({ text: eidName, type: 'eid' }); // l'Aïd en premier : information prioritaire
    }

    // 5. Jours vertueux d'un jour précis, écrits dans la case (hadiths authentiques, voir VIRTUOUS_DAYS)
    const virtuous = VIRTUOUS_DAYS[hijri.monthNameFR]?.[hDay];
    if (virtuous) info.labels.push({ text: virtuous, type: 'virtuous' });
    return info;
}

/**
 * Normalise les périodes de vacances renvoyées par l'API education.gouv.fr.
 * - L'API donne la date de reprise : on recule d'un jour pour obtenir le dernier jour de vacances.
 * - Les doublons Élèves / Enseignants (été) sont réduits à la période des élèves.
 * - Une période d'un seul jour (pont) ou sans fin connue ("Début des Vacances d'Été") reste visible.
 * - Saisons en minuscules ("Vacances d'Hiver" → "Vacances d'hiver") ; Noël et Toussaint gardent leur majuscule.
 * @param {Array} records - Enregistrements bruts de l'API
 */
function normalizeSchoolHolidays(records) {
    return records
        .map((item) => item.record.fields)
        .filter((f) => f.population !== 'Enseignants')
        .map((f) => {
            const start = DATE_UTILS.toParisISO(f.start_date);
            const endDate = new Date(f.end_date);
            endDate.setDate(endDate.getDate() - 1);
            let end = DATE_UTILS.toParisISO(endDate);
            if (end < start) {
                // Été annoncé sans date de fin : jusqu'au 31 août ; sinon (pont) : le jour même
                end = /été/i.test(f.description || '') ? `${start.slice(0, 4)}-08-31` : start;
            }
            const name = (f.description || 'Vacances')
                .replace(/^Début des /, '')
                .replace(/(d'|de )(Hiver|Été|Printemps|Automne)/g, (m, prefix, season) => prefix + season.toLowerCase()); // \b ignore les lettres accentuées (É)
            return { name, start, end };
        });
}

/**
 * Récupère les données officielles (Jours fériés & Vacances scolaires Zone C).
 * Stratégie "stale-while-revalidate" : le cache localStorage est appliqué immédiatement,
 * puis l'API est toujours interrogée ; onUpdate est rappelé si les données ont changé.
 * @param {Function} onUpdate - Appelée à chaque fois que de nouvelles données sont appliquées
 */
export async function fetchExternalData(onUpdate = () => {}) {
    // Sécurité : Vérifie que l'environnement global est prêt avant de lancer les requêtes
    if (typeof window === 'undefined' || !window.CONFIG) return;

    const apply = (data) => {
        window.CONFIG.publicHolidays = { ...(window.CONFIG.publicHolidays || {}), ...data.publicHolidays };
        window.CONFIG.schoolHolidays = data.schoolHolidays || [];
        parsedHolidaysCache = null; // Force le re-calcul des vacances
    };

    // 1. Cache : affichage immédiat des dernières données connues
    let cachedJSON = null;
    try {
        const cached = localStorage.getItem(CACHE_KEY);
        if (cached) {
            const data = JSON.parse(cached);
            cachedJSON = JSON.stringify({ publicHolidays: data.publicHolidays, schoolHolidays: data.schoolHolidays });
            apply(data);
            console.log('📦 Données appliquées depuis le cache (localStorage)');
            onUpdate();
        }
    } catch (e) {
        console.warn('Erreur lecture cache:', e);
    }

    // 2. API : toujours interrogée pour récupérer les dates les plus récentes
    try {
        // Vacances depuis le 1er janvier de l'année précédente (couvre l'année scolaire en cours)
        const since = `${new Date().getFullYear() - 1}-01-01`;
        const where = encodeURIComponent(`zones="Zone C" and location="Créteil" and end_date>="${since}"`);
        const [resPublic, resSchool] = await Promise.all([
            fetch('https://calendrier.api.gouv.fr/jours-feries/metropole.json'),
            fetch(
                `https://data.education.gouv.fr/api/explore/v2.0/catalog/datasets/fr-en-calendrier-scolaire/records?select=description,start_date,end_date,population&where=${where}&timezone=Europe/Paris&order_by=start_date&limit=100`
            )
        ]);
        if (!resPublic.ok || !resSchool.ok) throw new Error(`HTTP ${resPublic.status} / ${resSchool.status}`);

        const fresh = {
            publicHolidays: await resPublic.json(),
            schoolHolidays: normalizeSchoolHolidays((await resSchool.json()).records)
        };
        const freshJSON = JSON.stringify(fresh);
        localStorage.setItem(CACHE_KEY, JSON.stringify({ timestamp: Date.now(), ...fresh }));

        if (freshJSON !== cachedJSON) {
            apply(fresh);
            console.log("✅ Jours fériés et vacances scolaires mis à jour depuis l'API");
            onUpdate();
        }
    } catch (e) {
        console.warn('⚠️ Mode hors ligne ou erreur API : conservation des données en cache.', e);
    }
}

/**
 * Récupère la configuration client (JSON).
 * @param {string} [defaultId] - ID par défaut si non présent dans l'URL.
 */
export async function fetchClientConfig(defaultId = null) {
    const params = new URLSearchParams(window.location.search);
    const mosqueId = params.get('mosque') || defaultId;
    if (!mosqueId) return null;

    try {
        const response = await fetch(`clients/${mosqueId}.json`);
        if (!response.ok) throw new Error(`Client ${mosqueId} introuvable`);
        return await response.json();
    } catch (e) {
        console.error('Erreur chargement config client:', e);
        return null;
    }
}

/**
 * Récupère les surcharges spécifiques pour le Ramadan (horaires manuels).
 */
export async function fetchRamadanOverrides() {
    try {
        const response = await fetch('data/ramadan_overrides.json');
        return response.ok ? await response.json() : {};
    } catch {
        return {};
    }
}

/**
 * Applique la couleur de thème du client (--brand) au document.
 * @param {Object} config - Configuration client
 */
export function applyTheme(config) {
    if (!config?.theme?.color_brand) return;
    document.documentElement.style.setProperty('--brand', config.theme.color_brand);
}
