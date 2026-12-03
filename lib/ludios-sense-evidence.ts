import { aggregateSenseHistory, evaluateSense, shiftDate } from "./ludios-sense-detection";
import { historyWindows, type StoredSenseHistory } from "./ludios-sense-history";
import type { SenseCountry, SenseEvaluation, SenseEvidence, SenseGame, SenseGrowthSignal } from "./ludios-sense-types";

// Keep one compact assessment per reporting day and comparable country basket.
// A prior negative is evidence too: it distinguishes a changed estimate from a missed run.
type Assessment = {
  date: string; selection: string; contributors: string; signal: SenseEvaluation["signal"];
  latest: number | null; observedAt: string; event?: SenseEvidence; outcome?: "qualified" | "withdrawn" | "inconclusive";
};
type NegativeSeries = {selection:string; contributors:string; observedAt:string;
  days:[string,SenseEvaluation["signal"],number|null][]};
export type EvidenceHistory = { assessments?: Assessment[]; negativeSeries?:NegativeSeries[] };

function assessments(app:EvidenceHistory): Assessment[] {
  return [...(app.assessments ?? []), ...(app.negativeSeries ?? []).flatMap(group =>
    group.days.map(([date,signal,latest]) => ({date, signal, latest, selection:group.selection,
      contributors:group.contributors, observedAt:group.observedAt})))];
}
export function hasEvidenceFor(app:EvidenceHistory, countries:SenseCountry[]) {
  const selection=countryKey(countries);
  return app.assessments?.some(row=>row.selection===selection) || app.negativeSeries?.some(row=>row.selection===selection);
}

const key = (item: Assessment) => [item.date, item.selection, item.contributors].join("/");
const growth = (signal: SenseEvaluation["signal"]): signal is SenseGrowthSignal => signal === "confirmed_momentum" || signal === "early_warning";
const countryKey = (countries: SenseCountry[]) => [...countries].sort().join(",");

export function mergeAssessments(left: EvidenceHistory, right: EvidenceHistory): EvidenceHistory {
  const items = [...assessments(left), ...assessments(right)];
  if (!items.length) return {};
  const unique = new Map<string, Assessment>();
  const cutoff = shiftDate(items.reduce((max, a) => a.date > max ? a.date : max, items[0].date), -14);
  for (const item of items) {
    if (item.date < cutoff) continue;
    const id = key(item), prior = unique.get(id);
    if (!prior) { unique.set(id, item); continue; }
    const newest = prior.observedAt > item.observedAt ? prior : item;
    const events = [prior.event, item.event].filter((e): e is SenseEvidence => !!e);
    const first = events.sort((a, b) => a.firstKnownAt.localeCompare(b.firstKnownAt))[0];
    unique.set(id, first ? { ...newest, event: first } : newest);
  }
  const positives:Assessment[] = [], groups = new Map<string,NegativeSeries>();
  for (const row of unique.values()) {
    if (row.event) { positives.push(row); continue; }
    const id = [row.selection,row.contributors,row.observedAt].join("/");
    const group = groups.get(id) ?? {selection:row.selection,contributors:row.contributors,observedAt:row.observedAt,days:[]};
    group.days.push([row.date,row.signal,row.latest]);
    groups.set(id,group);
  }
  return { assessments:positives, negativeSeries:[...groups.values()] };
}

export function savedAssessment(row: {date:string; observed_at:string; countries:SenseCountry[];
  signal:SenseEvaluation["signal"]; latest:number|null; recent_average:number|null; baseline:number|null;
  growth:number|null; flags:string[]}, store:SenseGame["store"], appId:string, countries:SenseCountry[]): Assessment {
  const selection = countryKey(countries), contributors = countryKey(row.countries);
  const assessment:Assessment = {date:row.date, selection, contributors, signal:row.signal, latest:row.latest, observedAt:row.observed_at};
  if (growth(row.signal)) {
    const eventId = [store,appId,selection,contributors,row.date].join("/");
    assessment.event = {eventId,breakoutId:eventId,kind:"live",date:row.date,firstKnownAt:row.observed_at,
      countries:row.countries,signal:row.signal,latest:row.latest,recentAverage:row.recent_average,
      baseline:row.baseline,growth:row.growth,flags:row.flags,previous:null};
  }
  return assessment;
}

export function collectSenseEvidence(app: EvidenceHistory, source: StoredSenseHistory, game: SenseGame,
  countries: SenseCountry[], observedAt: string) {
  const selection = countryKey(countries), end = game.evaluation.date;
  const history = new Map(assessments(app).map(row => [key(row), row]));
  const windows = countries.map(country => historyWindows(source, country));
  const coverage = new Map<string, boolean>();
  function covered(date: string) {
    if (!coverage.has(date)) coverage.set(date, windows.every(list => list.some(w => w.start <= date && date <= w.end)));
    return coverage.get(date)!;
  }
  const events: SenseEvidence[] = [];
  let historicalDaysChecked = 0;
  for (let offset = 14; offset >= 0; offset--) {
    const date = shiftDate(end, -offset);
    let evaluation = game.evaluation, contributing = game.availableCountries;
    if (offset) {
      // Never turn an unqueried leading edge into a launch or short-history baseline.
      // With a truncated window only an ordinary signal can be reconstructed, and
      // only if all 24 detector input days were queried and every market is present.
      let complete = true;
      for (let i = 0; i < 28; i++) {
        if (!covered(shiftDate(date, -i))) { complete = false; break; }
      }
      if (!complete && !Array.from({length:24}, (_, i) => covered(shiftDate(date, -i))).every(Boolean)) continue;
      const aggregate = aggregateSenseHistory(source.histories, countries, date);
      contributing = aggregate.availableCountries;
      evaluation = evaluateSense(aggregate.history, date, game.releaseDate);
      if (!complete && (contributing.length !== countries.length || evaluation.variant !== "ordinary")) continue;
      historicalDaysChecked++;
    }
    const contributors = countryKey(contributing);
    const record: Assessment = { date, selection, contributors, signal:evaluation.signal, latest:evaluation.latest, observedAt };
    const id = key(record), prior = history.get(id);
    if (prior?.event) {
      record.event = prior.event;
      const unknown = evaluation.signal === "insufficient_data" || evaluation.signal === "rebound" ||
        evaluation.latest === null || (prior.event.signal === "confirmed_momentum" && evaluation.recentAverage === null);
      record.outcome = growth(evaluation.signal) ? "qualified" : unknown ? "inconclusive" : "withdrawn";
      if (record.outcome !== (prior.outcome ?? "qualified") &&
          !game.evaluation.rechecks?.some(check => check.date === date && countryKey(check.countries) === contributors)) {
        (game.evaluation.rechecks ??= []).push({date, originalSignal:prior.event.signal,
          originalLatest:prior.event.latest!, countries:contributing, checkedAt:observedAt,
          signal:evaluation.signal, latest:evaluation.latest, outcome:record.outcome});
      }
    }
    if (growth(evaluation.signal) && !record.event) {
      const previousEpisode = [...history.values()].filter(row => row.event && row.selection === selection &&
        row.contributors === contributors && Math.abs(Date.parse(date) - Date.parse(row.date)) <= 6 * 86400000)
        .sort((a,b) => a.event!.firstKnownAt.localeCompare(b.event!.firstKnownAt) || a.date.localeCompare(b.date))[0]?.event;
      const eventId = [game.store, game.appId, selection, contributors, date].join("/");
      record.event = { eventId, breakoutId:previousEpisode?.breakoutId ?? eventId,
        kind:prior && !growth(prior.signal) ? "revised" : offset ? "catch_up" : "live",
        date, firstKnownAt:observedAt, countries:contributing, signal:evaluation.signal,
        latest:evaluation.latest, recentAverage:evaluation.recentAverage, baseline:evaluation.baseline,
        growth:evaluation.growth, flags:evaluation.flags,
        previous:prior ? {signal:prior.signal, latest:prior.latest, observedAt:prior.observedAt} : null };
      events.push(record.event);
    } else if (record.event && !offset && growth(evaluation.signal)) {
      events.push(record.event);
    }
    history.set(id, record);
  }
  game.evaluation.evidence = { historicalDaysChecked, lookbackDays:14, events };
  Object.assign(app, mergeAssessments({}, {assessments:[...history.values()]}));
}
