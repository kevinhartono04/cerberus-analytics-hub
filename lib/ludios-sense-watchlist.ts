import { shiftDate } from "@/lib/ludios-sense-detection";
import type { SenseGame, SenseRunResponse } from "@/lib/ludios-sense-types";

export const hasSenseSignal = (game: SenseGame) => ["confirmed_momentum", "early_warning"].includes(game.evaluation.signal);

/** Saved detections only: no reconstruction from revised estimates or future reports. */
export function buildSenseWatchlist(current: SenseRunResponse, previous: SenseRunResponse[]): SenseGame[] {
  if (!current.result) return [];
  const detections = new Map<string, { game: SenseGame; first: string; last: string; source: SenseRunResponse }>();
  for (const report of [...previous, current]) {
    if (!report.result || report.result.filters.date > current.result.filters.date ||
      [...report.result.filters.countries].sort().join() !== [...current.result.filters.countries].sort().join()) continue;
    for (const game of report.result.games) {
      const t = current.result.watermarks[game.store];
      const date = game.evaluation.date;
      if (!t || date < shiftDate(t, -6) || date > t || !hasSenseSignal(game) || game.classification !== "included") continue;
      const key = `${game.store}:${game.appId}`, old = detections.get(key);
      if (!old) detections.set(key, { game, first: date, last: date, source: report });
      else {
        old.first = date < old.first ? date : old.first;
        if (date >= old.last) Object.assign(old, { game, last: date, source: report });
      }
    }
  }
  const observations = new Map(current.result.games.map(game => [`${game.store}:${game.appId}`,game]));
  return [...detections.values()].map(({ game: detected, first, last, source }) => {
    const observed = observations.get(`${detected.store}:${detected.appId}`);
    const game = observed ?? { ...detected, evaluation: { ...detected.evaluation, date: current.result!.watermarks[detected.store]!, signal: "insufficient_data" as const, latest: null, recentAverage: null, baseline: null, growth: null, added: null, confidence: undefined, rechecks: undefined, weekAgo: undefined } };
    const reference = detected.evaluation.recentAverage ?? detected.evaluation.latest;
    const revised = game.evaluation.rechecks?.find(check => check.date === last &&
      check.countries.length === detected.availableCountries.length && check.countries.every(c => detected.availableCountries.includes(c)));
    let status: NonNullable<SenseGame["watch"]>["status"] = "insufficient_data";
    if (observed && hasSenseSignal(game) && game.evaluation.latest !== null && game.evaluation.recentAverage !== null) {
      status = "current_signal";
    } else if (revised?.outcome === "withdrawn") {
      status = "signal_withdrawn";
    } else if (observed && revised?.outcome !== "inconclusive" && game.evaluation.signal !== "insufficient_data" &&
      game.evaluation.latest !== null && game.evaluation.recentAverage !== null) {
      const holding = game.evaluation.signal !== "rebound" && game.evaluation.latest >= 1000 &&
        reference !== null && game.evaluation.recentAverage >= .8 * reference;
      status = holding ? "holding_scale" : "cooling_down";
    }
    return { ...game, history: [], watch: { firstDetected: first, lastDetected: last, referenceAverage: reference, status, sourceJobKey: observed ? current.jobKey : source.jobKey, sourceGeneratedAt: observed ? current.result!.generatedAt : source.result!.generatedAt, currentObserved: Boolean(observed) } };
  }).sort((a, b) => b.watch.lastDetected.localeCompare(a.watch.lastDetected) || (b.evaluation.latest ?? -1) - (a.evaluation.latest ?? -1));
}
