"""Read a completed standard-market Sense shortlist without starting a collection."""
import datetime
import json
import os
import sys
import urllib.error
import urllib.request

BASE = "https://cerberus-analytics-spec-generator.vercel.app/api/ludios-sense"
COUNTRIES = ["AU", "CA", "DE", "GB", "JP", "RU", "US"]


class SameHostOnly(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        raise SystemExit("Unexpected redirect from the configured Cerebral server")


def main(date):
    token = os.environ.get("LIZ_BEARER_TOKEN")
    if not token:
        raise SystemExit("Set LIZ_BEARER_TOKEN through your secret manager")
    client = urllib.request.build_opener(SameHostOnly())

    def post(path, body):
        request = urllib.request.Request(BASE + path, data=json.dumps(body).encode(),
            headers={"Authorization": "Bearer " + token, "Content-Type": "application/json"})
        with client.open(request, timeout=45) as response:
            return json.load(response)

    scan = post("/cache", {"date": date, "countries": COUNTRIES})["scan"]
    if not scan or scan["status"] != "completed":
        raise SystemExit("No completed saved report for this selection")
    for attempt in range(3):
        result = scan["result"]
        body = {"jobKey": scan["jobKey"], "generatedAt": result["generatedAt"], "scope": "shortlist"}
        if scan.get("reportRevision"):
            body["revision"] = scan["reportRevision"]
        try:
            page = post("/report", dict(body, page=0))
            count = len(page["result"]["games"])
            for index in range(1, page["pageCount"]):
                count += len(post("/report", dict(body, page=index))["result"]["games"])
            print(json.dumps({"date": date, "scope": page.get("scope", "legacy report"),
                "evaluated": page.get("totalRecords"), "returnedRows": count, "rule": result["ruleVersion"],
                "watermarks": result["watermarks"], "coverageComplete": result["coverageComplete"],
                "errors": result["errors"]}, indent=2))
            return
        except urllib.error.HTTPError as error:
            if error.code != 409 or attempt == 2:
                raise
            scan = post("/status", {"jobKey": scan["jobKey"]})
            if scan["status"] != "completed":
                raise SystemExit("Saved report changed and is still in progress")


if __name__ == "__main__":
    if len(sys.argv) != 2:
        raise SystemExit("Usage: python3 read_saved.py YYYY-MM-DD")
    main(datetime.date.fromisoformat(sys.argv[1]).isoformat())
