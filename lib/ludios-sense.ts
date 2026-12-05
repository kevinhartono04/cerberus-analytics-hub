import {collectSenseEvidence} from "./ludios-sense-evidence";
import {queueEnabled,queueKey} from "./ludios-sense-queue-types";
import { boundedSenseJson, prepareSenseManifest, readSenseRecord, readSenseDocument, hydrateSenseApps, hydrateSenseHistory, persistSenseHistory, persistSenseChart, senseChartKey, type ShardedHistory } from "@/lib/ludios-sense-storage";
import { historyWindows, mergeCountryHistory, mergeHistoryWindows, requiredHistoryWeeks } from "@/lib/ludios-sense-history";
import { safeSenseIconUrl } from "@/lib/ludios-sense-icons";
import { createHash, randomUUID } from "node:crypto";
import { getSenseUsage, reserveSenseRequest, recordSenseOrganizationUsage } from "@/lib/ludios-sense-usage";
import { sensorTowerRequest } from "@/lib/sensortower-api";
import { claimSenseLease, getSenseGameReport, getSenseDetectionReports, getTechLaunchReadinessCache, releaseSenseLease, saveTechLaunchReadinessCache } from "@/lib/db";
import { mergeSignalOrigins, trackSenseSignals, type SignalHistory } from "./ludios-sense-recheck";
import { aggregateSenseHistory, classifySense, evaluateSense, legacySenseRuleVersion, senseReportRank, supportedSenseRule, senseRuleVersion, shiftDate, validDownloads } from "@/lib/ludios-sense-detection";
import { senseCountryCodes, senseToday } from "@/lib/ludios-sense-types";
import { measureSenseTransfer, senseReadBytes, SENSE_RUN_READ_LIMIT } from "@/lib/ludios-sense-transfer";
import { buildSenseWatchlist } from "@/lib/ludios-sense-watchlist";
import type { SenseCountry, SenseFilters, SenseGame, SenseResult, SenseRunResponse, SenseStore } from "@/lib/ludios-sense-types";

type App = ShardedHistory & SignalHistory & { appId: string; name: string; publisher: string; iconUrl?: string | null; unifiedAppId?: string | null; categories: string[]; releaseDate: string | null; metadataAt?: string; discoveredDate: string; histories: Partial<Record<SenseCountry, Record<string, number | null>>>; countryHistory?: Partial<Record<SenseCountry, { start: string; end: string; at: string }>>; backfilled?: boolean; historyStart?: string; historyEnd?: string; historyAt?: string };
type StoreState = { apps: Record<string, App>; ids: string[]; historyIds: string[]; watermark?: string; rankingDate: string; datesFound: number; daysChecked: number; offset: number; lastDownloads: number; metadataIndex: number; historyIndex: number; week: number; historyBatchSize?: number; historyWeeks?: number[]; candidateIds?: string[]; phase: "discovery" | "metadata" | "history" | "done" };
type Job = { ruleVersion?: string; databaseReadBytes?: number; storageVersion?: 3; finalization?: { complete: boolean; android: number; ios: number }; jobKey: string; filters: SenseFilters; status: SenseRunResponse["status"]; createdAt: string; updatedAt: string; requests: number; progress: string; stores: Record<SenseStore, StoreState>; store: SenseStore; result?: SenseResult; error?: string; retry: number; retryAt?: string; subsetReuseChecked?: boolean; receipts: Array<{ endpoint: string; parameters: Record<string, string | number>; retrievedAt: string }> };
const stores: SenseStore[] = ["android", "ios"];
const now = () => new Date().toISOString();
const trace = (event: string, fields: Record<string, string | number | boolean>) => console.info("[ludios-sense]", JSON.stringify({ event, ...fields }));
const cacheKey = (filters: SenseFilters) => "sense:v1:" + createHash("sha256").update(JSON.stringify({date:filters.date,countries:[...new Set(filters.countries)].sort()})).digest("hex");
const sharedHistoryKey = "sense:history:shared:v2";
const historyKey = (filters: SenseFilters) => "sense:history:" + filters.countries.join(",");
const aliveUntil = () => new Date(Date.now() + 86400000 * 31).toISOString();
async function save(key: string, value: unknown) { if(key.startsWith("sense:chart:v3:"))return persistSenseChart(key,value); await saveTechLaunchReadinessCache({ cacheKey: key, payload: boundedSenseJson(await prepareSenseManifest(value)), createdAt: now(), expiresAt: key.startsWith("sense:chart:v3:") ? new Date(Date.now()+93*86400000).toISOString() : aliveUntil() }); }
const load = readSenseRecord;
const queueRuntime=async()=>(await import("./ludios-sense-queue-runtime")).senseQueueRuntime();
function needsBackfill(app: App, countries: SenseCountry[], t: string) {
  return countries.some(country => {
    const coverage = app.countryHistory?.[country] ?? (app.countryHistory === undefined && app.backfilled && app.histories[country] !== undefined && app.historyStart && app.historyEnd ? { start: app.historyStart, end: app.historyEnd } : null);
    return !coverage || coverage.start > shiftDate(t,-27) || coverage.end < shiftDate(t,-7);
  });
}

/** Merge per-country cache coverage; an older or narrower scan never removes another country's history. */
async function mergeHistories(first: Record<SenseStore, StoreState> | null, second: Record<SenseStore, StoreState> | null, countries: SenseCountry[]): Promise<Record<SenseStore, StoreState> | null> {
  if (!first && !second) return null;
  const combined = {} as Record<SenseStore, StoreState>;
  for (const store of stores) {
    const left = first?.[store], right = second?.[store];
    if (!left && !right) continue;
    const template = (right?.watermark ?? "") >= (left?.watermark ?? "") ? right ?? left! : left!;
    const apps: Record<string, App> = {};
    for (const source of [left, right]) for (const [id, original] of Object.entries(source?.apps ?? {})) {
      const incoming = structuredClone(original);
      const legacy = incoming.countryHistory === undefined;
      incoming.countryHistory ??= {};
      if (legacy && incoming.backfilled && incoming.historyStart && incoming.historyEnd) for (const country of countries) {
        if (incoming.histories[country] !== undefined && !incoming.countryHistory[country]) incoming.countryHistory[country] = { start: incoming.historyStart, end: incoming.historyEnd, at: incoming.historyAt ?? "" };
      }
      const current = apps[id];
      if (!current) { await persistSenseHistory(incoming); apps[id] = incoming; continue; }
      if (current.historyRef !== incoming.historyRef || !incoming.historyRef) { await hydrateSenseHistory(current); await hydrateSenseHistory(incoming); }
      else {
        // Identical observations can still have different queried coverage (including all-missing weeks).
        const windows = Object.fromEntries(senseCountryCodes.map(country => [country,mergeCountryHistory(current,incoming,country).windows]));
        apps[id] = { ...((incoming.metadataAt ?? "") > (current.metadataAt ?? "") ? incoming : current), ...mergeSignalOrigins(current,incoming), historyWindows:windows, discoveredDate: current.discoveredDate > incoming.discoveredDate ? current.discoveredDate : incoming.discoveredDate };
        continue;
      }
      const metadata = (incoming.metadataAt ?? "") > (current.metadataAt ?? "") ? incoming : current;
      const histories = { ...current.histories }, windows = { ...current.historyWindows };
      for (const country of new Set([...Object.keys(current.histories),...Object.keys(incoming.histories)]) as Set<SenseCountry>) {
        const merged = mergeCountryHistory(current,incoming,country);
        histories[country] = merged.histories; windows[country] = merged.windows;
      }
      apps[id] = { ...metadata, ...mergeSignalOrigins(current,incoming), discoveredDate: current.discoveredDate > incoming.discoveredDate ? current.discoveredDate : incoming.discoveredDate, histories, historyWindows:windows, historyRef:undefined, historyRefExpiresAt:undefined };
      await persistSenseHistory(apps[id]);

    }
    const cutoff = template.watermark ? shiftDate(template.watermark,-30) : null;
    if (cutoff) for (const id of Object.keys(apps)) if (apps[id].discoveredDate < cutoff) delete apps[id];
    combined[store] = { ...template, apps };
  }
  return combined;
}

async function warmHistory(filters: SenseFilters) {
  const shared = await load<Record<SenseStore, StoreState>>(sharedHistoryKey);
  if (shared) return shared;
  const basket = await load<Record<SenseStore, StoreState>>(historyKey(filters));
  return basket ?? (filters.countries.length === 7 ? null : await load<Record<SenseStore, StoreState>>("sense:history:AU,CA,DE,GB,JP,RU,US"));
}

/** Serialize shared-index publication independently of the short per-step scan lease. */
async function publishSharedHistory(job: Job) {
  const token=randomUUID();
  if(!await claimSenseLease(sharedHistoryKey+":lease",token,new Date(Date.now()+300000).toISOString()))
    throw new Error("Shared history publication is busy; retry this checkpoint.");
  try {
    const merged=await mergeHistories(await load<Record<SenseStore,StoreState>>(sharedHistoryKey),job.stores,job.filters.countries);
    await saveTechLaunchReadinessCache({cacheKey:sharedHistoryKey,payload:boundedSenseJson(await prepareSenseManifest(merged)),createdAt:now(),expiresAt:aliveUntil(),expectedSenseLease:token});
  } finally { await releaseSenseLease(sharedHistoryKey+":lease",token); }
}

/** A country subset uses the original saved observations and reporting dates, not revised warm history. */
async function subsetJob(source: Job, filters: SenseFilters): Promise<Job | null> {
  if (source.status !== "completed" || !source.result || !supportedSenseRule(source.result.ruleVersion) ||
    source.filters.date !== filters.date || !filters.countries.every(country => source.filters.countries.includes(country))) return null;
  if (source.result.games.length > 25) {
    if (source.result.games.some(game => !source.stores[game.store]?.apps[game.appId] || requiredHistoryWeeks(source.stores[game.store].apps[game.appId],filters.countries,game.evaluation.date,false).length)) return null;
    const timestamp=now();
    const derived: Job = {...source,stores:{...source.stores},jobKey:cacheKey(filters),filters,status:"running",createdAt:timestamp,updatedAt:timestamp,requests:0,retry:0,retryAt:undefined,receipts:[],subsetReuseChecked:true,
      progress:"Recalculating saved country observations…",finalization:{complete:source.result.coverageComplete,android:0,ios:0},
      result:{...source.result,filters,generatedAt:timestamp,games:[],requests:0,reusedFrom:source.result.reusedFrom ?? {jobKey:source.jobKey,countries:source.filters.countries,generatedAt:source.result.generatedAt}}};
    for (const store of stores) {
      derived.stores[store]={...source.stores[store],historyIds:source.result.games.filter(g=>g.store===store).map(g=>g.appId)};
      derived.stores[store].historyIndex=derived.stores[store].historyIds.length;
    }
    return derived;
  }
  const games: SenseGame[] = [];
  const timestamp = now();
  const targetKey = cacheKey(filters);
  const listingCountry = filters.countries.includes("US") ? "US" : filters.countries[0];
  for (const game of source.result.games) {
    const app = source.stores[game.store]?.apps[game.appId], t = game.evaluation.date;
    // Queried missing observations are reusable; a country that was never queried is not.
    if (!app || !t || requiredHistoryWeeks(app,filters.countries,t,false).length) return null;
    await hydrateSenseHistory(app);
    const aggregate = aggregateSenseHistory(app.histories,filters.countries,t);
    await persistSenseHistory(app);
    const evaluation = evaluateSense(aggregate.history,t,game.releaseDate,source.result.ruleVersion);
    if (game.store === "android") evaluation.flags.push("latest_android_provisional");
    if (aggregate.unavailableCountries.length) evaluation.flags.push("some_countries_unavailable");
    games.push({...game,...aggregate,evaluation,historyLoaded:true,iconUrl:game.iconUrl ?? app.iconUrl ?? null,unifiedAppId:game.unifiedAppId ?? app.unifiedAppId ?? null,
      url:game.store === "ios" ? `https://apps.apple.com/${listingCountry.toLowerCase()}/app/id${game.appId}` : `https://play.google.com/store/apps/details?id=${encodeURIComponent(game.appId)}&gl=${listingCountry}`});
    const derived = games[games.length-1];
    await save(senseChartKey(targetKey,timestamp,derived.store,derived.appId),derived);
    derived.history=[]; derived.historyLoaded=false;
  }
  sortResultGames(games);
  return {...source,jobKey:cacheKey(filters),filters,status:"completed",createdAt:timestamp,updatedAt:timestamp,requests:0,retry:0,retryAt:undefined,receipts:[],subsetReuseChecked:true,
    progress:"Recalculated from saved country data. No new Sensor Tower calls.",
    result:{...source.result,filters,generatedAt:timestamp,games,requests:0,reusedFrom:source.result.reusedFrom ?? {jobKey:source.jobKey,countries:source.filters.countries,generatedAt:source.result.generatedAt}}};
}

async function findSubsetJob(filters: SenseFilters): Promise<Job | null> {
  const extras = senseCountryCodes.filter(country => !filters.countries.includes(country));
  if (!extras.length) return null;
  const baskets = Array.from({length:(1 << extras.length)-1},(_,index) => {
    const mask=index+1;
    return [...filters.countries,...extras.filter((_,bit) => mask & (1 << bit))].sort() as SenseCountry[];
  });
  const full = baskets.find(countries => countries.length === senseCountryCodes.length)!;
  // The shared daily report is the usual source. Avoid reading every basket when it suffices.
  const firstKey=cacheKey({...filters,countries:full});
  const firstSummary=await load<SenseRunResponse>(firstKey+":summary");
  let partial: Job | null = null;
  async function candidate(key: string, summary: SenseRunResponse | null) {
    if (summary?.status !== "completed" || !supportedSenseRule(summary.result?.ruleVersion)) return null;
    const source=await load<Job>(key);
    return source ? subsetJob(source,filters) : null;
  }
  const first=await candidate(firstKey,firstSummary);
  if (first?.result?.coverageComplete) return first;
  partial=first;
  const remaining=baskets.filter(countries=>countries.length!==full.length).sort((a,b)=>a.length-b.length || a.join().localeCompare(b.join()));

  for (let index=0;index<remaining.length;index++) {
    const key=cacheKey({...filters,countries:remaining[index]});
    const derived=await candidate(key,await load<SenseRunResponse>(key+":summary"));
    if (derived?.result?.coverageComplete) return derived;
    partial ??= derived;
  }
  return partial;
}

async function saveSubsetJob(job: Job, lease: string) {
  // Retain the audit of calls already attempted by an older in-progress job; derivation adds none.
  const [previous,summary] = await Promise.all([load<Job>(job.jobKey),load<SenseRunResponse>(job.jobKey+":summary")]);
  job.requests=Math.max(job.requests,previous?.requests ?? 0,summary?.requests ?? 0);
  job.result!.requests=job.requests;
  job.receipts=previous?.receipts ?? [];
  if (job.status === "completed") await saveResult(job);
  await saveJob(job,lease);
  await save(job.jobKey+":paused",false);
  trace("subset_report_reused",{scan:job.jobKey.slice(-8),source:job.result!.reusedFrom!.jobKey.slice(-8),countries:job.filters.countries.join(","),games:job.result!.games.length});
}

export async function estimateSense(filters: SenseFilters) {
  const usage = await getSenseUsage();
  const summary = await readProgress(cacheKey(filters));
  const cachedReport = summary?.status === "completed" && supportedSenseRule(summary.result?.ruleVersion);
  // Viewing the allowance must never derive a subset or reconstruct warm histories.
  return {usage, knownGames:0, knownHistoryCalls:0, knownMetadataCalls:0, cachedReport,
    note:cachedReport ? "Saved report ready. No new Sensor Tower calls needed for this selection." :
      "No pre-scan call estimate is available. Calls are checked against the allowance as the scan runs."};
}

function response(job: Job, cached = false): SenseRunResponse {
  // Keep large scans below the hosting response limit; charts load on selection.
  const result = job.result ? { ...job.result, games: job.result.games.map(g => ({ ...g, history: [], historyLoaded: false })) } : undefined;
  return { jobKey: job.jobKey, status: job.status, requests: job.requests, progress: job.progress, result, error: job.error, cached };
}

async function saveResult(job: Job) {
  if (!job.result) return;
  for (const game of job.result.games) {
    if (game.historyLoaded !== false) {
      await save(senseChartKey(job.jobKey,job.result.generatedAt,game.store,game.appId), game);
      game.history = []; game.historyLoaded = false;
    }
  }
  await save("sense:result:"+job.jobKey+":"+job.result.generatedAt,{storageVersion:3,result:job.result,receipts:job.receipts});
}

async function saveJob(job: Job, lease: string) {
  for (const store of stores) for (const app of Object.values(job.stores[store].apps)) await persistSenseHistory(app);
  job.storageVersion = 3;
  // Bounds apply to the compact manifest too; never allow unbounded candidate growth.
  let payload: string;
  try { payload = boundedSenseJson(await prepareSenseManifest(job)); }
  catch (error) {
    await save(job.jobKey+":paused",true);
    const message = "Scan reached the safe storage limit. It has been paused for storage recovery.";
    await save(job.jobKey+":summary",{jobKey:job.jobKey,status:"error",requests:job.requests,progress:message,error:message,paused:true});
    throw error;
  }
  await saveTechLaunchReadinessCache({ cacheKey: job.jobKey, payload, createdAt: now(), expiresAt: aliveUntil(), senseJobStatus: job.status, expectedSenseLease:lease, senseSummaryPayload:boundedSenseJson(await prepareSenseManifest(response(job))) });
}

async function readProgress(key: string): Promise<SenseRunResponse | null> {
  const record = await getTechLaunchReadinessCache(key+":summary", 4*1024*1024, {senseProgress:true})
    ?? await getTechLaunchReadinessCache(key, 4*1024*1024, {senseProgress:true});
  if (!record || record.expiresAt && record.expiresAt <= now()) return null;
  const document = JSON.parse(record.payload);
  const result = document.result;
  // Strip inline legacy rows too (the database projection does this before network transfer).
  const {games: _games, gamePages: _pages, ...metadata} = result ?? {};
  const progress: SenseRunResponse = {
    queueEngine:document.queueEngine,jobKey:key, status:document.status, requests:document.requests, progress:document.progress,
    error:document.error, reportRevision:record.createdAt, reportPageCount:document.reportPageCount ?? (result ? Math.max(1,result.gamePages?.length ?? 0) : 0),
    ...(result ? {result:{...metadata,games:[]},reportLoaded:false} : {}),
  };
  if (Buffer.byteLength(JSON.stringify(progress)) > 16*1024) throw new Error("Scan progress exceeds its transfer budget");
  return progress;
}

export async function getSenseProgress(key: string): Promise<SenseRunResponse> {
  if (!/^sense:v1:[a-f0-9]{64}$/.test(key)) throw new Response("Invalid scan ID", {status:400});
  const progress = await readProgress(key);
  if (!progress) throw new Response("Scan not found", {status:404});
  if(progress.queueEngine===1){
    const worker=await getTechLaunchReadinessCache("sense:worker:"+key,1024);
    return {...await (await queueRuntime()).progress(key),workerActive:Boolean(worker && worker.expiresAt>now())};
  }
  return {...progress, paused:Boolean(await load<boolean>(key+":paused"))};
}

/** One explicit saved report page, pinned to the requested report version. */
export async function getSenseReportPage(key: string, generatedAt: string, page = 0, revision?: string, scope: "all"|"shortlist" = "all") {
  if (!/^sense:v1:[a-f0-9]{64}$/.test(key) || !Number.isInteger(page) || page<0 || page>=512)
    throw new Response("Invalid report page", {status:400});
  const record=await getTechLaunchReadinessCache(key+":summary",4*1024*1024);
  if(!record || record.expiresAt && record.expiresAt<=now())throw new Response("Report unavailable",{status:404});
  if(revision && record.createdAt!==revision)throw new Response("Report changed; reload it",{status:409});
  const summary=JSON.parse(record.payload) as SenseRunResponse & {result?:SenseResult & {gamePages?:string[]}};
  if(summary.queueEngine===1)return (await queueRuntime()).store.report(key,page,revision,generatedAt,scope);
  if (!summary?.result || summary.result.generatedAt !== generatedAt) throw new Response("Report changed; reload it", {status:409});
  const {gamePages, ...metadata} = summary.result;
  const pageCount = gamePages?.length || 1;
  if (page >= pageCount) throw new Response("Report page not found", {status:404});
  let games = summary.result.games;
  if (gamePages?.length) {
    const ref = gamePages[page];
    if (!/^sense:games:v4:[a-f0-9]{64}$/.test(ref)) throw new Error("Invalid saved report page");
    games = await readSenseDocument<SenseGame[]>(ref,256*1024) ?? (()=>{throw new Error("Saved report page is unavailable");})();
  }
  return {result:{...metadata,games},page,pageCount,revision:record.createdAt};
}

export async function getSenseStatus(key: string): Promise<SenseRunResponse> {
  if (!/^sense:v1:[a-f0-9]{64}$/.test(key)) throw new Response("Invalid scan ID", { status: 400 });
  const summary = await load<SenseRunResponse>(key + ":summary");
  if(summary?.queueEngine===1){
    const engine=await queueRuntime(),progress=await engine.progress(key);
    if(!progress.result)return progress;
    const games:SenseGame[]=[];let pages=1,bytes=0;
    for(let page=0;page<pages;page++){
      const report=await engine.store.report(key,page,progress.reportRevision,progress.result.generatedAt);pages=report.pageCount;
      bytes+=Buffer.byteLength(JSON.stringify(report.result.games));
      if(bytes>24*1024*1024)throw new Error("Saved report exceeds its read budget");
      games.push(...report.result.games);
    }
    return {...progress,reportLoaded:true,result:{...progress.result,games}};
  }
  const job = summary ? null : await load<Job>(key);
  if (!summary && !job) throw new Response("Scan not found", { status: 404 });
  return { ...(summary ?? response(job!)), paused: Boolean(await load<boolean>(key + ":paused")) };
}

export async function getSenseGame(key: string, appId: string, store: SenseStore, generatedAt?: string): Promise<SenseGame> {
  if (!/^sense:v1:[a-f0-9]{64}$/.test(key)) throw new Response("Invalid scan ID", { status: 400 });
  const timestamp = generatedAt ?? (await getSenseProgress(key)).result?.generatedAt;
  if (timestamp) {
    const chart = await load<SenseGame>(senseChartKey(key,timestamp,store,appId));
    if (chart) return {...chart,historyLoaded:true};
    const summary = await getSenseProgress(key);
    // New reports must never fall back to a giant legacy JSON query for a missing shard.
    if (summary?.result?.generatedAt === timestamp && summary.reportLoaded === false) {
      const manifest = await readSenseDocument<Job>(key);
      if (manifest?.storageVersion===3) throw new Response("Saved game history is unavailable",{status:409});
    }
  }
  const keys = generatedAt ? ["sense:result:" + key + ":" + generatedAt, key] : [key];
  const record = await getSenseGameReport(keys,appId,store);
  const result = record ? (JSON.parse(record.payload) as {result:SenseResult}).result : undefined;
  if (generatedAt && result?.generatedAt !== generatedAt) throw new Response("This saved report is unavailable. Run check to refresh it.", { status: 409 });
  const game = result?.games.find(g => g.appId === appId && g.store === store);
  if (!game) throw new Response("Game report not found", { status: 404 });
  return { ...game, historyLoaded: true };
}

export async function getSenseWatchlist(key: string) {
  const header=await getSenseProgress(key);
  const current=header.queueEngine===1?{...header,result:header.result?{...header.result,games:await (await queueRuntime()).store.detections(key)}:undefined}:await getSenseStatus(key);
  if (!current.result) return [];
  const filters = current.result.filters;
  const previous = await getSenseDetectionReports(Array.from({length:7},(_,i)=>{
    const selected={...filters,date:shiftDate(filters.date,-i-1)};
    return [queueKey(selected)+":summary",cacheKey(selected)+":summary"];
  }).flat());
  const selectedReports=new Map<string,typeof previous[number]>();
  for(const record of previous){
    const report=JSON.parse(record.payload),date=report.result?.filters?.date ?? record.cacheKey;
    const existing=selectedReports.get(date);
    if(!existing || report.queueEngine===1)selectedReports.set(date,record);
  }
  const reports: SenseRunResponse[]=[];
  for(const record of selectedReports.values()){
    if(record.expiresAt && record.expiresAt<=now())continue;
    const report=JSON.parse(record.payload);
    if(report.queueEngine===1){
      report.result.games=await (await queueRuntime()).store.detections(record.cacheKey.slice(0,-8));
    }else if(report.result?.gamePages){
      const full=await load<SenseRunResponse>(record.cacheKey);
      if(!full?.result)continue;
      report.result.games=full.result.games.filter(game=>game.classification==="included" && ["confirmed_momentum","early_warning"].includes(game.evaluation.signal));
    }
    reports.push(report);
  }
  if(header.queueEngine===1){
    const observed=await (await queueRuntime()).store.observations(key,reports.flatMap(report=>report.result?.games ?? []).map(game=>({store:game.store,appId:game.appId})));
    current.result.games=[...new Map([...current.result.games,...observed].map(game=>[game.store+":"+game.appId,game])).values()];
  }
  return buildSenseWatchlist(current,reports);
}

export async function setSensePaused(key: string, paused: boolean): Promise<SenseRunResponse> {
  const header=await readProgress(key);
  if(header?.queueEngine===1){
    if(!paused && !queueEnabled())throw Response.json({error:"Queue collection is disabled; saved reports remain available"},{status:409});
    return (await import("./ludios-sense-queue-store")).queueProgress(await (await queueRuntime()).store.pause(key,paused));
  }
  if(queueEnabled()){
    if(!paused)throw Response.json({error:"Legacy scan remains paused; migrate it before continuing."},{status:409});
  }
  await getSenseProgress(key);
  await save(key + ":paused", paused);
  return getSenseProgress(key);
}

/** Server work is bounded per invocation; durable jobs resume via the worker cron. */
export async function runSenseWorker(key: string, budgetMs = 240000, savedOnly = false) {
  return measureSenseTransfer("worker", () => runMeasuredWorker(key,budgetMs,savedOnly),{isolated:true});
}

async function runMeasuredWorker(key: string, budgetMs: number, savedOnly: boolean) {
  const token = randomUUID(), workerKey = "sense:worker:" + key;
  if (!await claimSenseLease(workerKey, token, new Date(Date.now() + budgetMs + 60000).toISOString())) { trace("worker_busy", { scan: key.slice(-8) }); return; }
  trace("worker_started", { scan: key.slice(-8), budgetMs });
  const deadline = Date.now() + budgetMs;
  let previousRequests:number|undefined;
  try {
    while (Date.now() < deadline - 45000) {
      const next = await advanceSense(key,savedOnly);
      if (next.status !== "running" || next.paused) return;
      const delay=next.queueEngine===1 && previousRequests===next.requests?100:1100;
      previousRequests=next.requests;
      await new Promise(resolve => setTimeout(resolve,delay));
    }
  } catch(error) {
    if (!(error instanceof Error) || !error.message.includes("transfer budget")) throw error;
    await save(key+":paused",true);
    trace("transfer_budget_paused",{scan:key.slice(-8)});
  } finally { await releaseSenseLease(workerKey, token); trace("worker_stopped", { scan: key.slice(-8) }); }
}

export async function continuePendingSenseJobs() {
  // Scheduled continuation is only for existing guarded queue jobs. The daily
  // starter and legacy pending index must never be invoked from this path.
  if(!queueEnabled())return 0;
  const token = randomUUID(), leaseKey = "sense:cron:discovery:lease";
  if (!await claimSenseLease(leaseKey, token, new Date(Date.now() + 360000).toISOString())) return 0;
  try {
    const pending = await (await queueRuntime()).store.pendingContinuations();
    for(const candidate of pending){
      const progress=await getSenseProgress(candidate.key);
      if(progress.queueEngine!==1 || progress.status!=="running" || progress.paused || progress.workerActive)continue;
      // The worker rechecks pause/safety state and claims its own lease before
      // advancing the durable checkpoint. Browser and cron triggers may race.
      trace("continuation_selected",{scan:candidate.key.slice(-8),requests:progress.requests,savedOnly:candidate.savedOnly});
      await runSenseWorker(candidate.key,240000,candidate.savedOnly);
      return 1;
    }
    return 0;
  } finally {
    await releaseSenseLease(leaseKey, token);
  }
}

export async function startSense(filters: SenseFilters): Promise<SenseRunResponse> {
  if(!queueEnabled()){
    const saved=await readProgress(queueKey(filters));
    if(saved?.queueEngine===1){
      if(saved.status!=="completed")throw Response.json({error:"Queue collection is disabled; this scan remains stopped"},{status:409});
      return {...await getSenseProgress(saved.jobKey),cached:true};
    }
  }
  if(queueEnabled()){
    await (await import("./ludios-sense-queue-runtime")).requireSenseQueueBootstrap();
    const engine=await queueRuntime();
    if(await engine.store.get(queueKey(filters)))return (await engine.start(filters))!;
    const legacy=await readProgress(cacheKey(filters));
    if(legacy?.status==="completed" && supportedSenseRule(legacy.result?.ruleVersion))return {...await getSenseProgress(legacy.jobKey),cached:true};
    if(legacy?.status==="running")throw Response.json({error:"This legacy scan remains paused. Prepare its queue migration before resuming."},{status:409});
    return (await engine.start(filters))!;
  }
  const key = cacheKey(filters), token = randomUUID();
  await save(key + ":paused", false);
  if (!await claimSenseLease(key + ":lease", token, new Date(Date.now() + 60000).toISOString())) {
    const pending = await load<Job>(key);
    if (pending) return response(pending);
    throw new Response(JSON.stringify({ error: "A scan is starting. Try again in a moment." }), { status: 409, headers: { "Content-Type": "application/json" } });
  }
  try {
    const summary=await load<SenseRunResponse>(key+":summary");
    if (summary?.status === "completed" && supportedSenseRule(summary.result?.ruleVersion)) return {...summary,cached:true};
    const existing = await load<Job>(key);
    if (existing?.status === "completed" && supportedSenseRule(existing.result?.ruleVersion)) return response(existing,true);
    if (existing?.status === "running" && existing.finalization) return response(existing);
    const subset = await findSubsetJob(filters);
    if (subset) { await saveSubsetJob(subset,token); return response(subset,true); }
    if (existing?.status === "running") return response(existing);
    if (!process.env.SENSOR_TOWER_TOKEN?.trim()) throw new Error("Sensor Tower is not configured on this server. Set SENSOR_TOWER_TOKEN in the server environment.");
    const previous = await warmHistory(filters);
    const today = now().slice(0,10);
    const latest = filters.date < today ? filters.date : shiftDate(today, -1);
    const states = Object.fromEntries(stores.map(store => {
      const apps: Record<string, App> = {};
      for (const [id, app] of Object.entries(previous?.[store]?.apps ?? {})) {
        // Do not reuse future observations when the user selects an older t.
        apps[id] = structuredClone(app); // Cache only; candidateIds below controls which games are evaluated.
      }
      return [store, { apps, candidateIds: Object.keys(apps).filter(id => apps[id].discoveredDate <= latest && apps[id].discoveredDate >= shiftDate(latest,-30)), ids: [], historyIds: [], rankingDate: latest, datesFound: 0, daysChecked: 0, offset: 0, lastDownloads: Number.MAX_VALUE, metadataIndex: 0, historyIndex: 0, week: 0, phase: "discovery" }];
    })) as unknown as Record<SenseStore, StoreState>;
    const job: Job = { ruleVersion:senseRuleVersion, jobKey: key, filters, status: "running", createdAt: now(), updatedAt: now(), requests: 0, progress: "Discovering Android games across the selected countries…", stores: states, store: "android", retry: 0, receipts: [], subsetReuseChecked:true };
    await saveJob(job,token);
    return response(job);
  } finally { await releaseSenseLease(key + ":lease", token); }
}

/** Cache-only: may save a recalculated subset, but never starts upstream work. */
export async function getCachedSense(filters: SenseFilters): Promise<SenseRunResponse | null> {
  const exact=await readProgress(queueKey(filters));
  if(exact?.queueEngine===1)return {...await getSenseProgress(exact.jobKey),cached:exact.status==="completed"};
  if(queueEnabled()){
    await (await import("./ludios-sense-queue-runtime")).requireSenseQueueBootstrap();
    const saved=await (await queueRuntime()).cached(filters);
    if(saved)return saved;
    const legacy=await readProgress(cacheKey(filters));
    return legacy ? {...await getSenseProgress(legacy.jobKey),cached:legacy.status==="completed"} : null;
  }
  const key=cacheKey(filters);
  const summary=await readProgress(key);
  if (summary?.status === "completed" && supportedSenseRule(summary.result?.ruleVersion)) return {...await getSenseProgress(key),cached:true};
  if (summary?.status === "running" && summary.result?.reusedFrom) return getSenseProgress(key);
  const subset=await findSubsetJob(filters);
  if (subset) {
    const token=randomUUID();
    if (await claimSenseLease(key+":lease",token,new Date(Date.now()+60000).toISOString())) {
      try {
        // An in-flight step may have completed while the source report was being read.
        const current=await readProgress(key);
        if (current?.status === "completed" && supportedSenseRule(current.result?.ruleVersion)) return {...await getSenseProgress(key),cached:true};
        await saveSubsetJob(subset,token);
        return response(subset,true);
      } finally { await releaseSenseLease(key+":lease",token); }
    }
  }
  return summary ? {...await getSenseProgress(key),cached:summary.status==="completed"} : null;
}
export async function startDailySense() {
  const filters:SenseFilters={date:senseToday(),countries:["AU","CA","DE","GB","JP","RU","US"]};
  const existing=await getCachedSense(filters);
  return existing && existing.status!=="error" ? existing : startSense(filters);
}

/** One upstream request per step. State and leases survive serverless restarts. */
export async function advanceSense(key: string, savedOnly = false): Promise<SenseRunResponse> {
  if(queueEnabled()){
    const engine=await queueRuntime();
    const checkpoint=await engine.store.get(key);
    if(!checkpoint)throw Response.json({error:"Legacy scan remains paused; migrate it before continuing."},{status:409});
    return engine.advance(key,savedOnly,checkpoint);
  }
  return measureSenseTransfer("step",()=>advanceMeasuredSense(key,savedOnly));
}

async function advanceMeasuredSense(key: string, savedOnly: boolean): Promise<SenseRunResponse> {
  const readStart=senseReadBytes();
  if (!/^sense:v1:[a-f0-9]{64}$/.test(key)) throw new Response("Invalid scan ID", { status: 400 });
  const initial = await getSenseProgress(key);
  if (initial.paused || initial.status !== "running") return initial;
  const lease = randomUUID();
  if (!await claimSenseLease(key + ":lease", lease, new Date(Date.now() + 60000).toISOString())) return initial;
  let requestLease = false;
  try {
    let job: Job | null;
    try { job = await readSenseRecord<Job>(key,4*1024*1024, checkpoint => {
      if (!checkpoint.subsetReuseChecked) return undefined;
      const selected: Record<SenseStore,string[]> = {android:[],ios:[]};
      if (checkpoint.finalization) {
        for (const store of stores) {
          const state=checkpoint.stores[store];
          const ids=checkpoint.finalization.complete ? state.historyIds : state.historyIds.slice(0,state.historyIndex);
          selected[store]=ids.slice(checkpoint.finalization[store],checkpoint.finalization[store]+25);
        }
        return selected;
      }
      const state=checkpoint.stores[checkpoint.store];
      if (state.phase!=="history") return undefined;
      selected[checkpoint.store]=state.historyIds.slice(state.historyIndex,state.historyIndex+25);
      if (!selected[checkpoint.store].length && checkpoint.store==="ios")
        for(const store of stores) selected[store]=checkpoint.stores[store].historyIds.slice(0,25);
      return selected;
    }); }
    catch (error) {
      if (!(error instanceof Error) || !error.message.includes("safe storage limit")) throw error;
      const stopped = {...initial,paused:true,error:error.message,progress:error.message};
      await save(key+":paused",true);
      await save(key+":summary",stopped);
      trace("oversized_checkpoint_paused",{scan:key.slice(-8)});
      return stopped;
    }
    if (!job) return initial;
    if (job.status !== "running") return response(job);
    if ((job.databaseReadBytes ?? 0)>=SENSE_RUN_READ_LIMIT) {
      await save(key+":paused",true);
      return {...initial,paused:true,progress:"Scan paused after reaching its database transfer budget. Review before restarting."};
    }
    if (savedOnly && (!job.finalization || !job.result?.reusedFrom)) throw new Error("Saved-data worker cannot perform an upstream scan.");
    // Existing runs started before subset reuse was available can stop before their next request.
    if (!job.subsetReuseChecked) {
      const subset=await findSubsetJob(job.filters);
      if (subset) { await saveSubsetJob(subset,lease); return response(subset,true); }
      job.subsetReuseChecked=true;
    }
    // The compact summary journals attempted requests without rewriting all histories.
    job.requests = Math.max(job.requests, initial.requests);
    if (job.retryAt && job.retryAt > now()) return response(job);
    const started = Date.now();
    requestLease = await claimSenseLease("sense:upstream:lease", lease, new Date(Date.now() + 60000).toISOString());
    if (!requestLease) return response(job);
    try {
      await step(job);
      job.retry = 0; delete job.retryAt;
    } catch (error) {
      const message = error instanceof Error ? error.message : "Sensor Tower request failed";
      if(message.includes("transfer budget")) throw error;
      job.retry++;
      if (message.includes("allowance") || message.includes("budget")) { job.error = message; await finish(job, false); }
      else if (job.retry >= 3 || message.includes("budget") || message.includes("access") || message.includes("configured") || message.includes("Unexpected") || message.includes("duplicate")) { job.status = "error"; job.error = message; }
      else { job.retryAt = new Date(Date.now() + Math.min(60000, 10000 * 2 ** job.retry)).toISOString(); job.progress = `${message}. Retrying shortly (${job.retry}/3)…`; }
    }
    job.updatedAt = now();
    const owner = await getTechLaunchReadinessCache(key + ":lease");
    if (owner?.payload !== lease) return getSenseProgress(key);
    job.databaseReadBytes=(job.databaseReadBytes ?? 0)+senseReadBytes()-readStart;
    if(job.status==="running" && job.databaseReadBytes>=SENSE_RUN_READ_LIMIT){
      await save(key+":paused",true);
      job.progress="Scan paused after reaching its database transfer budget. Review before restarting.";
    }
    await saveJob(job,lease);
    trace("step_completed", { scan: key.slice(-8), store: job.store, phase: job.stores[job.store].phase, requests: job.requests, elapsedMs: Date.now() - started, historyCompleted: job.stores[job.store].historyIndex, rssBytes:process.memoryUsage().rss, heapBytes:process.memoryUsage().heapUsed });
    return {...response(job),paused:(job.databaseReadBytes ?? 0)>=SENSE_RUN_READ_LIMIT};
  } finally {
    if (requestLease) await releaseSenseLease("sense:upstream:lease", lease, 1000);
    await releaseSenseLease(key + ":lease", lease);
  }
}

async function sensor(job: Job, endpoint: string, parameters: Record<string, string | number>) {
  const rankingKey = endpoint === "/v1/facets/metrics" ? "sense:ranking:" + createHash("sha256").update(JSON.stringify(parameters)).digest("hex") : null;
  if (rankingKey) { const cached = await load<{ retrievedAt: string; payload: unknown }>(rankingKey); if (cached && Date.now() - Date.parse(cached.retrievedAt) < 7 * 86400000) return cached.payload; }
  if (job.requests >= 1000) throw new Error("Sensor Tower request budget reached; discovery is incomplete. Choose fewer countries or retry later.");
  await reserveSenseRequest();
  job.requests++;
  await save(job.jobKey + ":summary", response(job)); // Durable attempt count; full history is checkpointed once after the response.
  const token = process.env.SENSOR_TOWER_TOKEN?.trim();
  if (!token) throw new Error("Sensor Tower is not configured on this server");
  const url = new URL(endpoint, "https://api.sensortower.com");
  Object.entries(parameters).forEach(([key, value]) => url.searchParams.set(key, String(value)));
  url.searchParams.set("auth_token", token);
  const started = Date.now();
  const res = await sensorTowerRequest(url);
  trace("sensor_response", { scan: job.jobKey.slice(-8), endpoint, status: res.status, elapsedMs: Date.now() - started, apps: String(parameters.app_ids ?? "").split(",").filter(Boolean).length, responseBytes:Buffer.byteLength(res.body), rssBytes:process.memoryUsage().rss, heapBytes:process.memoryUsage().heapUsed });
  await recordSenseOrganizationUsage(res.usageHeaders);
  if (res.status < 200 || res.status >= 300) throw new Error(res.status === 401 || res.status === 403 ? "Sensor Tower token or product access is unavailable" : `Sensor Tower returned HTTP ${res.status}`);
  let payload: unknown;
  try { payload = JSON.parse(res.body.replaceAll(token, "[REDACTED]")); } catch { throw new Error("Unexpected Sensor Tower JSON response"); }
  job.receipts.push({ endpoint, parameters, retrievedAt: now() });
  if (rankingKey && Array.isArray((payload as { data?: unknown[] })?.data) && (payload as { data: unknown[] }).data.length) await save(rankingKey, { retrievedAt: now(), payload });
  return payload;
}

async function step(job: Job) {
  if (job.finalization) { await finish(job,job.finalization.complete); return; }
  const store = job.store, s = job.stores[store], countryList = job.filters.countries.join(",");
  if (s.phase === "discovery") {
    const p = await sensor(job, "/v1/facets/metrics", { bundle: "mobile_store_top_apps", order_by: "est_mobile_downloads:desc", breakdown: "app_id", start_date: s.rankingDate, end_date: s.rankingDate, regions: countryList, devices: store === "ios" ? "iphone,ipad" : "android", entities: "app_id:name", limit: 200, offset: s.offset }) as { data: Array<{ app_id: string | number; est_mobile_downloads: number }>; entities?: { app_id?: Record<string, { name?: string }> }; meta?: { total_count?: number } };
    if (!Array.isArray(p?.data)) throw new Error("Unexpected Sensor Tower ranking response");
    const seen = new Set<string>();
    for (const row of p.data) {
      const id = String(row.app_id);
      if (!id || !validDownloads(row.est_mobile_downloads) || row.est_mobile_downloads > s.lastDownloads || seen.has(id)) throw new Error("Unexpected ranking order or duplicate app");
      seen.add(id); s.lastDownloads = row.est_mobile_downloads;
      if (row.est_mobile_downloads < 1000) continue;
      if (!s.apps[id] && Object.keys(s.apps).length >= 25000) throw new Error("Unexpected candidate limit reached; scan stopped before storage growth.");
      s.apps[id] ??= { appId: id, name: p.entities?.app_id?.[id]?.name ?? id, publisher: "", categories: [], releaseDate: null, discoveredDate: s.rankingDate, histories: {} };
      if (s.candidateIds && !s.candidateIds.includes(id)) s.candidateIds.push(id);
      if (s.rankingDate > s.apps[id].discoveredDate) s.apps[id].discoveredDate = s.rankingDate;
    }
    if (p.data.length && !s.watermark) s.watermark = s.rankingDate;
    s.offset += p.data.length;
    const done = !p.data.length || s.lastDownloads < 1000 || s.offset >= (p.meta?.total_count ?? Infinity);
    if (done) {
      if (s.offset > 0) s.datesFound++;
      s.daysChecked++; s.offset = 0; s.lastDownloads = Number.MAX_VALUE;
      s.rankingDate = shiftDate(s.rankingDate, -1);
      if (s.datesFound >= 3 || s.daysChecked >= 7) {
        if (!s.watermark || s.datesFound < 3) throw new Error(`Discovery incomplete for ${store}: three reporting days are not available`);
        s.ids = (s.candidateIds ?? Object.keys(s.apps)).sort(); s.phase = "metadata";
      }
    }
    job.progress = `${store === "ios" ? "iOS" : "Android"}: discovered ${Object.keys(s.apps).length.toLocaleString()} apps above the combined floor; ${s.datesFound}/3 reporting dates checked.`;
  } else if (s.phase === "metadata") {
    const remaining = s.ids.filter(id => !s.apps[id].metadataAt || Date.now() - Date.parse(s.apps[id].metadataAt!) >= 30 * 86400000);
    const batch = remaining.slice(0,25);
    if (batch.length) {
      const p = await sensor(job, `/v1/${store}/apps`, { app_ids: batch.join(","), country: job.filters.countries.includes("US") ? "US" : job.filters.countries[0] }) as { apps: Array<Record<string, unknown>> };
      if (!Array.isArray(p?.apps)) throw new Error("Unexpected Sensor Tower app details response");
      for (const raw of p.apps) {
        const app = s.apps[String(raw.app_id)];
        if (!app || !batch.includes(app.appId)) throw new Error("Unexpected app in metadata response");
        app.name = String(raw.name ?? app.name); app.publisher = String(raw.publisher_name ?? "");
        app.iconUrl = safeSenseIconUrl(raw.icon_url);
        app.unifiedAppId = typeof raw.unified_app_id === "string" && raw.unified_app_id.trim() ? raw.unified_app_id.trim() : null;
        app.categories = Array.isArray(raw.categories) ? raw.categories.map(String) : [];
        app.releaseDate = typeof raw.release_date === "string" ? raw.release_date.slice(0,10) : null;
      }
      // Missing metadata stays reviewable and does not cause an endless loop.
      batch.forEach(id => { s.apps[id].metadataAt = now(); });
      job.progress = `${store === "ios" ? "iOS" : "Android"}: loading app details (${s.ids.length - remaining.length + batch.length}/${s.ids.length}).`;
    } else {
      s.historyIds = s.ids.filter(id => classifySense(id, store, s.apps[id].categories).classification !== "excluded");
      // Group identical interval plans so one missing week never forces a full batch to backfill.
      const plans=new Map(s.historyIds.map(id=>[id,requiredHistoryWeeks(s.apps[id],job.filters.countries,s.watermark!,s.watermark!>=shiftDate(now().slice(0,10),-7))]));
      s.historyIds.sort((a,b)=>plans.get(a)!.length-plans.get(b)!.length || plans.get(a)!.join(",").localeCompare(plans.get(b)!.join(",")) || a.localeCompare(b));
      s.phase = "history";
    }
  } else if (s.phase === "history") {
    const refreshRecent = s.watermark! >= shiftDate(now().slice(0,10),-7);
    if (s.week === 0) {
      const remaining = s.historyIds.slice(s.historyIndex,s.historyIndex+25);
      const plan = remaining.length ? requiredHistoryWeeks(s.apps[remaining[0]],job.filters.countries,s.watermark!,refreshRecent) : [];
      const signature=plan.join(",");
      const boundary=remaining.findIndex(id=>requiredHistoryWeeks(s.apps[id],job.filters.countries,s.watermark!,refreshRecent).join(",")!==signature);
      s.historyBatchSize=Math.min(25,boundary<0?remaining.length:boundary);
      s.historyWeeks=plan;
    }
    const batch = s.historyIds.slice(s.historyIndex,s.historyIndex+(s.historyBatchSize ?? 25));
    if (!batch.length) {
      s.phase = "done";
      if (store === "android") { job.store = "ios"; job.progress = "Discovering iOS games across the selected countries…"; }
      else await finish(job);
      return;
    }
    // Finish already-running legacy batches before adopting the interval plan.
    const weeks=s.historyWeeks ?? (batch.every(id=>!needsBackfill(s.apps[id],job.filters.countries,s.watermark!))?[0]:[0,1,2,3]);
    if (!weeks.length) { s.historyIndex+=batch.length; s.week=0; job.progress=`${store}: reused saved download history (${s.historyIndex}/${s.historyIds.length} games).`; return; }
    const length=weeks.length*7;
    const end=shiftDate(s.watermark!,-weeks[s.week]*7),start=shiftDate(end,-6);
    const p = await sensor(job, `/v1/${store}/sales_report_estimates`, { app_ids: batch.join(","), countries: countryList, date_granularity: "daily", start_date: start, end_date: end });
    if (!Array.isArray(p)) throw new Error("Unexpected Sensor Tower history response");
    const normalized = new Map<string, number | null>();
    for (const raw of p) {
      const country = raw[store === "ios" ? "cc" : "c"] as SenseCountry, id = String(raw.aid), date = typeof raw.d === "string" ? raw.d.slice(0,10) : "";
      if (!batch.includes(id) || !job.filters.countries.includes(country) || date < start || date > end) throw new Error("Unexpected app, country or date in history response");
      const parts = store === "ios" ? [raw.iu, raw.au] : [raw.u];
      const value = parts.every(validDownloads) ? parts.reduce((a: number, b: number) => a + b, 0) : null;
      const key = `${id}:${country}:${date}`;
      if (normalized.has(key) && normalized.get(key) !== value) throw new Error("Conflicting duplicate download observation");
      normalized.set(key, value);
    }
    for (const id of batch) {
      const app = s.apps[id];
      await hydrateSenseHistory(app);
      for (const country of job.filters.countries) {
        app.histories[country] ??= {};
        for (let i = 0; i < 7; i++) {
          const d = shiftDate(start, i), value = normalized.get(`${id}:${country}:${d}`);
          if (validDownloads(value)) app.histories[country]![d] = value;
          else delete app.histories[country]![d]; // Omitted observations remain missing, including revisions.
        }
        app.historyWindows ??= {};
        app.historyWindows[country] = mergeHistoryWindows([...historyWindows(app,country),{start,end,at:now()}]);
      }
      app.historyAt = now();
    }
    s.week++;
    if (s.week * 7 >= length) { batch.forEach(id => { s.apps[id].backfilled = true; s.apps[id].historyStart = shiftDate(s.watermark!, -27); s.apps[id].historyEnd = s.watermark; }); s.historyIndex += batch.length; s.week = 0; }
    job.progress = `${store === "ios" ? "iOS" : "Android"}: loading ${length}-day download history (${s.historyIndex}/${s.historyIds.length} games complete${s.week ? `; current batch week ${s.week}/${length / 7}` : ""}), all selected countries together.`;
  }
}

function sortResultGames(games: SenseGame[]) {
  games.sort((a,b) => senseReportRank(a.evaluation) - senseReportRank(b.evaluation) || (b.evaluation.added ?? 0) - (a.evaluation.added ?? 0) || (b.evaluation.growth ?? 0) - (a.evaluation.growth ?? 0) || a.appId.localeCompare(b.appId));
}

/** Materialize at most 25 charts per checkpoint, including allowance-limited partial reports. */
async function finish(job: Job, complete = true) {
  const listingCountry = job.filters.countries.includes("US") ? "US" : job.filters.countries[0];
  if (!job.finalization) {
    job.finalization = {complete,android:0,ios:0};
    job.result = { filters: job.filters, generatedAt: now(), watermarks: Object.fromEntries(stores.map(s => [s, job.stores[s].watermark])), games: [], requests: job.requests, errors: complete ? [] : [job.error ?? "Call allowance reached; coverage is incomplete."], coverageComplete: complete, ruleVersion: job.ruleVersion ?? legacySenseRuleVersion };
  }
  const result = job.result!;
  let remaining = 25;
  for (const store of stores) {
    const s = job.stores[store];
    const ids = complete ? s.historyIds : s.historyIds.slice(0,s.historyIndex);
    while (job.finalization[store] < ids.length && remaining > 0) {
      const id = ids[job.finalization[store]], app = s.apps[id], t = s.watermark!;
      await hydrateSenseHistory(app);
      const aggregate = aggregateSenseHistory(app.histories, job.filters.countries, t);
      const evaluation = evaluateSense(aggregate.history, t, app.releaseDate, result.ruleVersion);
      if (store === "android") evaluation.flags.push("latest_android_provisional");
      if (aggregate.unavailableCountries.length) evaluation.flags.push("some_countries_unavailable");
      const game: SenseGame = { appId: id, store, name: app.name, publisher: app.publisher, iconUrl: app.iconUrl, unifiedAppId: app.unifiedAppId, releaseDate: app.releaseDate, ...classifySense(id, store, app.categories), ...aggregate, evaluation, retrievedAt: app.historyAt ?? now(), url: store === "ios" ? `https://apps.apple.com/${listingCountry.toLowerCase()}/app/id${id}` : `https://play.google.com/store/apps/details?id=${encodeURIComponent(id)}&gl=${listingCountry}` };
      if (!result.reusedFrom && result.ruleVersion === senseRuleVersion) {
        trackSenseSignals(app,app,game,job.filters.countries,now());
        collectSenseEvidence(app,app,game,job.filters.countries,now());
      }
      await save(senseChartKey(job.jobKey,result.generatedAt,store,id),game);
      game.history=[]; game.historyLoaded=false;
      result.games.push(game);
      await persistSenseHistory(app);
      job.finalization[store]++; remaining--;
    }
  }
  const done = stores.every(store => job.finalization![store] >= (complete ? job.stores[store].historyIds.length : job.stores[store].historyIndex));
  if (!done) { job.progress = `Saving game reports (${result.games.length} complete)…`; return; }
  // Publish shared coverage once; intermediate batches only update their private checkpoint.
  for (const store of stores) await hydrateSenseApps(job.stores[store]);
  if (!result.reusedFrom) await publishSharedHistory(job);
  sortResultGames(result.games);
  await saveResult(job);
  job.status = "completed"; job.progress = complete ? "Check complete. Downloads are combined across the selected countries, separately for each store." : "Call allowance reached. Partial report saved; some games or stores were not checked.";
  delete job.finalization;
  for (const store of stores) for (const app of Object.values(job.stores[store].apps)) await persistSenseHistory(app);
  const previous = await load<Record<SenseStore, StoreState>>(historyKey(job.filters));
  if (!result.reusedFrom && complete && (!previous || (previous.ios.watermark ?? "") <= (job.stores.ios.watermark ?? ""))) await save(historyKey(job.filters), job.stores);
}
