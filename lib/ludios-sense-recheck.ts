import { mergeAssessments, type EvidenceHistory } from "./ludios-sense-evidence";
import { evaluateSense, shiftDate, validDownloads } from "./ludios-sense-detection";
import { historyWindows, type StoredSenseHistory } from "./ludios-sense-history";
import type { SenseCountry, SenseGame, SenseGrowthSignal, SenseRecheck } from "./ludios-sense-types";

type OriginalSignal = {
  date: string; basket: string; countries: SenseCountry[]; signal: SenseGrowthSignal;
  observedAt: string; latest: number; downloads: (number | null)[];
  recheck?: SenseRecheck;
};
export type SignalHistory = EvidenceHistory & { signalOrigins?: OriginalSignal[] };

const countryKey = (countries: SenseCountry[]) => [...countries].sort().join(",");

export function mergeSignalOrigins(left: SignalHistory, right: SignalHistory): SignalHistory {
  const origins = [...(left.signalOrigins ?? []), ...(right.signalOrigins ?? [])];
  const evidence = mergeAssessments(left, right);
  if (!origins.length) return evidence;
  const unique = new Map<string, OriginalSignal>();
  for (const item of origins) {
    const key = [item.basket, item.date, countryKey(item.countries)].join("/");
    const previous = unique.get(key);
    if (!previous || item.observedAt < previous.observedAt) {
      unique.set(key, item);
      continue;
    }
    if (item.observedAt !== previous.observedAt || !item.recheck) continue;
    // Keep the latest inconclusive attempt until the first conclusive refresh.
    const priorCheck = previous.recheck;
    if (!priorCheck || (priorCheck.outcome === "inconclusive" &&
      (item.recheck.outcome !== "inconclusive" || item.recheck.checkedAt > priorCheck.checkedAt)) ||
      (priorCheck.outcome !== "inconclusive" && item.recheck.outcome !== "inconclusive" &&
        item.recheck.checkedAt < priorCheck.checkedAt)) {
      unique.set(key, item);
    }
  }
  const all = [...unique.values()].sort((a,b) => a.date.localeCompare(b.date));
  const cutoff = shiftDate(all[all.length-1].date,-27);
  return {...evidence,signalOrigins:all.filter(item => item.date >= cutoff)};
}

// Run while finalizing a new collection, using its existing country/day observations.
// Frozen baseline values cover the left edge that has aged out of the next 28-day window.
export function trackSenseSignals(app: SignalHistory, source: StoredSenseHistory, game: SenseGame,
  selection: SenseCountry[], observedAt: string) {
  const {evaluation, availableCountries} = game;
  const basket = countryKey(selection);
  const contributors = countryKey(availableCountries);
  const earliest = shiftDate(evaluation.date,-27);
  const origins = (app.signalOrigins ?? []).filter(item => item.date >= earliest);
  const checks: SenseRecheck[] = [];
  for (const original of origins) {
    if (original.basket !== basket || original.date > evaluation.date || original.observedAt >= observedAt) continue;
    const windows = original.countries.map(c => historyWindows(source,c));
    const refreshed = (date: string, since = original.observedAt) => windows.every(list =>
      list.some(w => w.start <= date && date <= w.end && w.at > since));
    const comparisonDays = original.signal === "confirmed_momentum" ? [0,1,2] : [0];
    if ((!original.recheck || original.recheck.outcome === "inconclusive") &&
      comparisonDays.every(offset => refreshed(shiftDate(original.date,-offset),original.recheck?.checkedAt))) {
      const history = original.downloads.map((saved, i) => {
        const date = shiftDate(original.date,i-27);
        if (!refreshed(date)) return {date, downloads:saved};
        const values = original.countries.map(c => source.histories[c]?.[date]);
        return {date, downloads:values.every(validDownloads) ? values.reduce((sum,n) => sum+n,0) : null};
      });
      const revised = evaluateSense(history,original.date,game.releaseDate);
      const qualified = revised.signal === "confirmed_momentum" || revised.signal === "early_warning";
      const missing = revised.signal === "insufficient_data" || revised.signal === "rebound" || revised.latest === null ||
        (original.signal === "confirmed_momentum" && revised.recentAverage === null);
      original.recheck = {date:original.date, originalSignal:original.signal, originalLatest:original.latest,
        countries:original.countries, checkedAt:observedAt, signal:revised.signal, latest:revised.latest,
        outcome:qualified ? "qualified" : missing ? "inconclusive" : "withdrawn"};
      if (original.recheck.outcome !== "inconclusive") original.downloads = [];
    }
    if (original.recheck && original.recheck.checkedAt <= observedAt) checks.push(original.recheck);
  }
  if (checks.length) evaluation.rechecks = checks.sort((a,b) => b.date.localeCompare(a.date));
  const currentCheck = checks.find(check => check.date === evaluation.date && check.outcome === "qualified" &&
    check.signal === evaluation.signal && countryKey(check.countries) === contributors);
  if (currentCheck) evaluation.confidence = "rechecked";
  if (evaluation.confidence === "fresh" && (evaluation.signal === "early_warning" || evaluation.signal === "confirmed_momentum") &&
    evaluation.latest !== null && !origins.some(o => o.date === evaluation.date && o.basket === basket && countryKey(o.countries) === contributors)) {
    origins.push({date:evaluation.date,basket,countries:[...availableCountries],signal:evaluation.signal,
      latest:evaluation.latest,observedAt,downloads:game.history.map(p => p.downloads)});
  }
  if (origins.length || app.signalOrigins) app.signalOrigins = origins;
}
