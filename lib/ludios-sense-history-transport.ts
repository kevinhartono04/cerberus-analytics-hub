import {shiftDate} from "./ludios-sense-detection";

/** Pack an already size-checked history projection on the database side. */
export function packSenseHistorySql(query:string) {
  return `WITH parsed AS MATERIALIZED (SELECT bounded.*,bounded.payload::jsonb AS doc FROM (${query}) bounded)
    SELECT cache_key,CASE WHEN doc->>'format'='4' THEN (
    (doc-'histories'-'historyWindows') || jsonb_build_object('historyTransport',2,'series',coalesce((
      SELECT jsonb_object_agg(country.key,(
        SELECT jsonb_build_array(min(day)::text,
          coalesce(string_agg(coalesce(nullif(gap,1)::text,''),',' ORDER BY day) FILTER (WHERE gap IS NOT NULL),''),
          coalesce(jsonb_agg(value ORDER BY day),'[]'::jsonb))
        FROM (SELECT d.key::date AS day,d.value,d.key::date-lag(d.key::date) OVER (ORDER BY d.key) AS gap
          FROM jsonb_each(country.value) d) observations))
      FROM jsonb_each(doc->'histories') country),'{}'::jsonb))
    || CASE WHEN jsonb_typeof(doc->'historyWindows')='object' THEN
       jsonb_build_object('coverageGroups',coalesce((SELECT jsonb_agg(jsonb_build_array(markets,(
          SELECT coalesce(jsonb_agg(CASE WHEN jsonb_typeof(w)='object' AND (w-'start'-'end'-'at')='{}'::jsonb
            AND w ?& ARRAY['start','end','at'] THEN jsonb_build_array(
              (w->>'start')::date-date '2000-01-01',(w->>'end')::date-(w->>'start')::date,
              CASE WHEN w->>'at' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}[.][0-9]{3}Z$'
                THEN to_jsonb((extract(epoch FROM (w->>'at')::timestamptz)*1000)::bigint)
                ELSE w->'at' END)
            ELSE w END ORDER BY ord),'[]'::jsonb)
          FROM jsonb_array_elements(windows) WITH ORDINALITY entries(w,ord))))
        FROM (SELECT jsonb_agg(key ORDER BY key) markets,value windows
          FROM jsonb_each(doc->'historyWindows') GROUP BY value) groups),'[]'::jsonb))
       WHEN doc ? 'historyWindows' THEN jsonb_build_object('historyWindows',doc->'historyWindows')
       ELSE '{}'::jsonb END
    )::text ELSE payload END AS payload,payload_bytes,created_at,expires_at
    FROM parsed`;
}

export const senseHistoryTransportSql=packSenseHistorySql(`SELECT cache_key,
 CASE WHEN octet_length(payload)<=$2 THEN payload END AS payload,octet_length(payload) AS payload_bytes,created_at,expires_at
 FROM tech_launch_readiness_cache WHERE cache_key=$1 LIMIT 1`);

export function decodeSenseHistoryTransport(payload:string):string {
  const doc=JSON.parse(payload);
  if(doc.historyTransport!==2)return payload;
  type Series = [string|null,string,(number|null)[]];
  doc.histories=Object.fromEntries(Object.entries(doc.series as Record<string,Series>).map(([country,[start,gaps,values]])=>{
    let date=start!;
    const steps=gaps.split(",");
    return [country,Object.fromEntries(values.map((value,index)=>{
      if(index)date=shiftDate(date,Number(steps[index-1] || 1));
      return [date,value];
    }))];
  }));
  if(doc.coverageGroups) {
    doc.historyWindows=Object.fromEntries(doc.coverageGroups.flatMap(([countries,packed]:[string[],unknown[]])=>{
      const windows=packed.map(w=>{
        if(!Array.isArray(w))return w;
        const [offset,length,at]=w;
        const start=shiftDate("2000-01-01",offset);
        return {start,end:shiftDate(start,length),at:typeof at==="number"?new Date(at).toISOString():at};
      });
      return countries.map(country=>[country,windows]);
    }));
    delete doc.coverageGroups;
  }
  delete doc.series;
  delete doc.historyTransport;
  return JSON.stringify(doc);
}
