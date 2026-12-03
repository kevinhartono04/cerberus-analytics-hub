import { z } from "zod";

export const senseToday = (date = new Date()) => new Date(date.getTime() + 7 * 3600000).toISOString().slice(0,10);

export const senseCountries = { US: "United States", JP: "Japan", CA: "Canada", RU: "Russia", DE: "Germany", AU: "Australia", GB: "United Kingdom" } as const;
export type SenseCountry = keyof typeof senseCountries;
export type SenseStore = "ios" | "android";
export const senseCountryCodes = Object.keys(senseCountries) as SenseCountry[];
export const senseRequestSchema = z.object({
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(v => !Number.isNaN(Date.parse(v)) && new Date(v).toISOString().slice(0, 10) === v, "Choose a valid date").refine(v => v <= senseToday(), "Choose today or an earlier date"),
  countries: z.array(z.enum(["US", "JP", "CA", "RU", "DE", "AU", "GB"])).min(1, "Select at least one country").max(7).transform(v => [...new Set(v)].sort()),
});
export type SenseFilters = z.infer<typeof senseRequestSchema>;
export type SensePoint = { date: string; downloads: number | null };
export type SenseGrowthSignal = "confirmed_momentum" | "early_warning";
export type SenseRecheck = {
  date: string; originalSignal: SenseGrowthSignal; originalLatest: number; countries: SenseCountry[];
  checkedAt: string; signal: SenseEvaluation["signal"]; latest: number | null;
  outcome: "qualified" | "withdrawn" | "inconclusive";
};
export type SenseEvidence = {
  eventId: string; breakoutId: string; kind: "live" | "revised" | "catch_up";
  date: string; firstKnownAt: string; countries: SenseCountry[]; signal: SenseGrowthSignal;
  latest: number | null; recentAverage: number | null; baseline: number | null; growth: number | null; flags: string[];
  previous: {signal:SenseEvaluation["signal"]; latest:number | null; observedAt:string} | null;
};
export type SenseEvaluation = {
  evidence?: {historicalDaysChecked:number; lookbackDays:number; events:SenseEvidence[]};
  date: string; signal: SenseGrowthSignal | "rebound" | "launch_traction" | "insufficient_data" | "none";
  confidence?: "fresh" | "rechecked";
  rechecks?: SenseRecheck[];
  weekAgo?: { latest: number | null; recentAverage: number | null };
  variant: string | null; latest: number | null; recentAverage: number | null; baseline: number | null;
  growth: number | null; added: number | null; flags: string[]; activityDate: string | null; releaseAge: number | null;
};
export type SenseGame = {
  watch?: { firstDetected: string; lastDetected: string; referenceAverage: number | null; status: "current_signal" | "signal_withdrawn" | "holding_scale" | "cooling_down" | "insufficient_data"; sourceJobKey: string; sourceGeneratedAt: string; currentObserved: boolean };
  appId: string; store: SenseStore; name: string; publisher: string; genre: string; iconUrl?: string | null; unifiedAppId?: string | null;
  /** Optional store media; absent when the existing metadata source supplies none. */
  screenshotUrls?: string[];
  classification: "included" | "review" | "excluded"; releaseDate: string | null; url: string;
  history: SensePoint[]; historyLoaded?: boolean;
  availableCountries: SenseCountry[]; unavailableCountries: SenseCountry[];
  evaluation: SenseEvaluation; retrievedAt: string;
};
export type SenseResult = {
  filters: SenseFilters; generatedAt: string;
  reusedFrom?: { jobKey: string; countries: SenseCountry[]; generatedAt: string };
  watermarks: Partial<Record<SenseStore, string>>;
  games: SenseGame[]; errors: string[]; requests: number; coverageComplete: boolean; ruleVersion: string;
};
export type SenseRunResponse = { queueEngine?: 1; workerActive?: boolean; reportRevision?: string; reportPageCount?: number; reportLoaded?: boolean; reportScope?: "all"|"shortlist"; reportTotalRecords?: number; jobKey: string; status: "running" | "completed" | "error"; progress: string; requests: number; result?: SenseResult; error?: string; cached?: boolean; paused?: boolean };
