import { describe, expect, it } from "vitest";
import { aggregateSenseHistory, evaluateSense, senseReportRank, shiftDate } from "@/lib/ludios-sense-detection";
import { trackSenseSignals, mergeSignalOrigins, type SignalHistory } from "@/lib/ludios-sense-recheck";
import type { StoredSenseHistory } from "@/lib/ludios-sense-history";
import type { SenseCountry, SenseGame } from "@/lib/ludios-sense-types";
import { senseStatus } from "@/components/LudiosSenseBrowser";

const day = "2026-09-20";
const at = (offset:number) => shiftDate(day,offset);
const retrieved = (offset:number) => at(offset)+"T12:00:00Z";
const dates = Array.from({length:28},(_,i)=>at(i-27));
const totals = Object.fromEntries(dates.map((d,i)=>[d,i<25?400:1600]));
function game(source:StoredSenseHistory,date=day,countries:SenseCountry[]=["US"]):SenseGame {
  const aggregate=aggregateSenseHistory(source.histories,countries,date);
  return {store:"ios",appId:"test",name:"Test",classification:"included",genre:"Puzzle",publisher:"",releaseDate:null,
    retrievedAt:retrieved(0),url:"",...aggregate,evaluation:evaluateSense(aggregate.history,date,null)};
}
function history(values:Record<string,number|null>,offset:number):StoredSenseHistory {
  return {histories:{US:values},historyWindows:{US:[{start:dates[0],end:at(offset),at:retrieved(offset)}]}};
}
describe("Ludios Sense signal confidence",()=>{
  it("keeps genuinely short history eligible and separates an interrupted baseline",()=>{
    const values={[at(-2)]:1900,[at(-1)]:3100,[day]:3600};
    expect(game(history(values,0)).evaluation.signal).toBe("confirmed_momentum");
    const incomplete=game(history({...values,[at(-9)]:3900,[at(-8)]:4000,[at(-7)]:4100},0));
    expect(incomplete.evaluation).toMatchObject({signal:"rebound",weekAgo:{latest:4100,recentAverage:4000}});
    expect(senseStatus(incomplete)).toBe("Rebound, baseline incomplete");
    expect(senseReportRank(incomplete.evaluation)).toBe(2);
  });
  it("keeps a valid ordinary early warning when only the three-day baseline has a gap",()=>{
    const values={...totals,[at(-9)]:null,[at(-1)]:600,[day]:5000};
    expect(game(history(values,0)).evaluation).toMatchObject({signal:"early_warning",variant:"ordinary"});
  });
  it("marks the same reporting day as rechecked only for the original contributing basket",()=>{
    const state:SignalHistory={}, first=history(totals,0);
    trackSenseSignals(state,first,game(first,day,["US","JP"]),["US","JP"],retrieved(0));
    const second=history(totals,1), matched=game(second,day,["US","JP"]);
    trackSenseSignals(state,second,matched,["US","JP"],retrieved(1));
    expect(senseStatus(matched)).toBe("Rechecked momentum");
    second.histories.JP=totals;
    const expanded=game(second,day,["US","JP"]);
    trackSenseSignals(state,second,expanded,["US","JP"],retrieved(2));
    expect(senseStatus(expanded)).toBe("Fresh momentum");
    expect(expanded.evaluation.rechecks?.[0].countries).toEqual(["US"]);
  });
  it.each([[350,"withdrawn"],[1700,"qualified"],[null,"inconclusive"]] as const)(
    "rechecks the original date after a separate observation (%s)",(revisedLatest,outcome)=>{
      const state:SignalHistory={}, first=history(totals,0), original=game(first);
      trackSenseSignals(state,first,original,["US"],retrieved(0));
      expect(senseStatus(original)).toBe("Fresh momentum");
      const cached=game(first,at(1));
      trackSenseSignals(state,first,cached,["US"],retrieved(1));
      expect(cached.evaluation.rechecks).toBeUndefined();
      const updated=history({...totals,[at(-2)]:450,[at(-1)]:1600,[day]:revisedLatest,[at(1)]:9000},1);
      updated.histories.JP={[day]:99999,[at(1)]:99999};
      const other=game(updated,at(1),["US","JP"]);
      trackSenseSignals(state,updated,other,["US","JP"],retrieved(1));
      expect(other.evaluation.rechecks).toBeUndefined();
      const later=game(updated,at(1));
      trackSenseSignals(state,updated,later,["US"],retrieved(1));
      expect(later.evaluation.rechecks).toMatchObject([{date:day,originalLatest:1600,latest:revisedLatest,outcome,countries:["US"]}]);
      expect(original.evaluation.rechecks).toBeUndefined();
      expect(mergeSignalOrigins(state,state).signalOrigins?.filter(o=>o.date===day)).toHaveLength(1);
    });
});
