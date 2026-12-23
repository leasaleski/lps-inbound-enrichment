#!/usr/bin/env python3
"""Inbound enrichment box: a company's ICP -> a box any email can be run through.

Commands (stdlib only):
  check  validate icp.json (the gate: no field without an ICP line behind it)
  calls  print the exact Sumble calls for one email, to run it ahead of time
  add    save the responses for one email into runs/
  build  icp.json + runs/ -> inbound.html, and inbound-box.json for the account brief
"""

from __future__ import annotations

import argparse
import datetime as dt
import json
import re
import sys
from pathlib import Path
from typing import Any
from urllib.parse import urlparse

ASSETS = Path(__file__).resolve().parent.parent / "assets"
GROUPS = ("fit", "timing", "disqualifier")
ENTITY_TYPES = ("technology", "technology_category", "advanced_query", "project", "job_function")
ACCOUNT_ATTRS = (
    "employee_count", "industry", "headquarters_country", "tags", "jobs_count",
    "funding_last_round_type", "funding_last_round_date", "funding_last_round_raised",
)  # fmt: skip
# Kept in step with inbound-box.js.
PERSON_ATTRS = [
    "name", "job_title", "job_function", "job_level", "location", "linkedin_url",
    "current_employer", "technologies",
]  # fmt: skip
ORG_ATTRS = [
    "employee_count", "industry", "jobs_count", "headquarters_country", "tags",
    "funding_last_round_type", "funding_last_round_date", "funding_last_round_raised",
]  # fmt: skip
MIN_FIELDS, MAX_FIELDS = 8, 12
# Never on a customer's page: links into internal systems, calls or chat. Company names
# such as Notion or Salesforce are fine, they can be customers or competing tools.
PRIVATE = re.compile(
    r"granola\.ai/|fireflies\.ai/view|gong\.io/|slack\.com/(?:archives|app_redirect)|app\.slack\.com"
    r"|mail\.google\.com|(?:docs|drive)\.google\.com|lightning\.force\.com|my\.salesforce\.com"
    r"|app\.hubspot\.com|notion\.so/\w|app\.notion\.com|notion\.site/|mcp-internal|sumble\.com/admin",
    re.I,
)
SHARED_KEYS = ("company", "website", "prepared_for", "connector", "personas", "buyer_search")


def load(path: str | Path) -> Any:
    """Read JSON, including MCP results saved as [{"type": "text", "text": "..."}]."""
    data = json.loads(Path(path).read_text())
    if isinstance(data, list) and data and isinstance(data[0], dict) and "text" in data[0]:
        return json.loads(data[0]["text"])
    return data


def host(url: str | None) -> str:
    h = (urlparse(url if "//" in (url or "") else f"//{url}").hostname or "").lower()
    return h.removeprefix("www.")


def year_ago() -> str:
    return (dt.date.today() - dt.timedelta(days=365)).isoformat()


# ---------- ICP -> the request every email makes ----------


def entities(cfg: dict) -> tuple[list[dict], list[list[int]]]:
    """Entities to request, and which of them each field reads.

    Evidence fields read two: the last 12 months, and all time (so an older sign, or
    people who list the tool, still gives the rep an answer).
    """
    ents: list[dict] = []
    index: list[list[int]] = []

    def add(e: dict) -> int:
        if e not in ents:
            ents.append(e)
        return ents.index(e)

    for f in cfg["fields"]:
        m = f["measure"]
        if m["type"] == "account":
            index.append([])
            continue
        base = {"type": m["type"], "term": m["term"]}
        if m["type"] == "technology_category":
            base["granularity"] = "aggregate"
        if m["type"] == "job_function":
            index.append([add({**base, "metrics": ["people_count"]})])
            continue
        both = ["job_post_count"] if m["type"] == "project" else ["job_post_count", "people_count"]
        index.append([
            add({**base, "metrics": ["job_post_count"], "since": "12mo"}),
            add({**base, "metrics": both}),
        ])  # fmt: skip
    return ents, index


def credits(cfg: dict) -> int:
    ents, _ = entities(cfg)
    person = 1 + 7 + 20 + 12
    org = 1 + len(ORG_ATTRS) + sum(len(e["metrics"]) for e in ents)
    return person + org + 6 * 4 + 6 * 4


def icp_tech(cfg: dict) -> list[str]:
    slugs = set(cfg.get("related_tech") or [])
    for f in cfg["fields"]:
        m = f["measure"]
        if m["type"] == "technology":
            slugs.add(m["term"])
        for g in re.findall(r"technology\s+(?:IN\s*\(([^)]*)\)|EQ\s*('[^']*'))", str(m.get("term"))):
            slugs.update(re.findall(r"'([^']+)'", " ".join(g)))
    return sorted(slugs)


def validate(cfg: dict) -> tuple[list[str], list[str]]:
    errs, warns = [], []
    for k in ("company", "website", "buyer_search", "jobs_query", "default_say"):
        if not cfg.get(k):
            errs.append(f"'{k}' is missing")
    if (cfg.get("company") or "").strip().lower() == "sumble":
        errs.append("company is Sumble: this box is for a customer or prospect, ask which one")
    icp = cfg.get("icp") or {}
    sources = icp.get("sources") or []
    if not icp.get("summary"):
        errs.append("icp.summary is empty: pull the ICP first")
    site = host(cfg.get("website"))
    if len(sources) < 2 or not any(site and host(s.get("url")).endswith(site) for s in sources):
        errs.append("icp.sources needs 2 or more, one from the company's own site")
    people = cfg.get("personas") or []
    if not people:
        errs.append("personas is empty: list who buys")
    for p in people:
        if not p.get("name") or not (p.get("functions") or p.get("titles")) or not p.get("why"):
            errs.append(f"persona {p.get('name') or '?'}: needs name, why, and functions or titles")
    fields = cfg.get("fields") or []
    if not MIN_FIELDS <= len(fields) <= MAX_FIELDS:
        errs.append(f"need {MIN_FIELDS} to {MAX_FIELDS} fields, found {len(fields)}")
    if len({f.get("label") for f in fields}) != len(fields):
        errs.append("field labels must be unique")
    for f in fields:
        k = f.get("label") or "?"
        m = f.get("measure") or {}
        for req in ("label", "why", "icp_line"):
            if not f.get(req):
                errs.append(f"{k}: '{req}' is missing")
        if f.get("group") not in GROUPS:
            errs.append(f"{k}: group must be one of {GROUPS}")
        if m.get("type") == "account":
            if m.get("attr") not in ACCOUNT_ATTRS:
                errs.append(f"{k}: account attr must be one of {ACCOUNT_ATTRS}")
            if not any(x in m for x in ("min", "max", "any_of", "within_months")):
                errs.append(f"{k}: account fields need min, max, any_of or within_months")
        elif m.get("type") in ENTITY_TYPES:
            if not m.get("term"):
                errs.append(f"{k}: measure.term is missing")
            if not isinstance(f.get("strong"), int) or f["strong"] < 1:
                errs.append(f"{k}: strong must be a whole number of 1 or more")
        else:
            errs.append(f"{k}: measure.type must be account or one of {ENTITY_TYPES}")
    if sum(bool(f.get("say")) for f in fields) < 3:
        warns.append("fewer than 3 fields have a 'say' line: most replies will use default_say")
    if sum(f.get("group") == "disqualifier" for f in fields) < 1:
        errs.append("add at least 1 disqualifier: what kills a deal for this company")
    if sum(bool(f.get("generic")) for f in fields) > 2:
        errs.append("at most 2 generic fields: the rest must come from this company's ICP")
    if m := PRIVATE.search(json.dumps(cfg)):
        errs.append(
            f"'{m.group(0)}' is in the file. This page goes to the customer: keep internal "
            "links and quotes in research.md"
        )
    return errs, warns


def checked(path: str) -> dict:
    cfg = load(path)
    errs, warns = validate(cfg)
    for w in warns:
        print("warning:", w, file=sys.stderr)
    if errs:
        sys.exit("icp.json is not ready:\n- " + "\n- ".join(errs))
    return cfg


def cmd_check(a: argparse.Namespace) -> None:
    cfg = checked(a.icp)
    ents, _ = entities(cfg)
    print(json.dumps({
        "company": cfg["company"], "fields": len(cfg["fields"]), "entities": len(ents),
        "credits_per_email": credits(cfg), "technologies_to_look_up": icp_tech(cfg),
    }, indent=1))  # fmt: skip


def cmd_calls(a: argparse.Namespace) -> None:
    cfg = checked(a.icp)
    ents, _ = entities(cfg)
    live = [{**e, "since": year_ago()} if e.get("since") else e for e in ents]
    email = a.email.lower()
    org = {"url": email.split("@")[1]} if not a.company else {"name": a.company}
    orgs = "ORG_ID"
    print(json.dumps({
        "1. person (skip for shared inboxes)": {"tool": "FindMatchAndEnrichPeople", "input": {
            "people": [{"email": email}], "attributes": PERSON_ATTRS,
            "related_people": {"direction": ["managers", "direct_reports"],
                               "attributes": ["name", "job_title", "job_level"]}}},
        "1. org (same time as person)": {"tool": "FindMatchAndEnrichOrganizations", "input": {
            "organizations": [org], "attributes": ORG_ATTRS, "entities": live}},
        "2. buyers": {"tool": "SearchPeople", "input": {
            "organization_ids": [orgs], "search": cfg["buyer_search"],
            "attributes": ["job_title", "job_level", "job_function"], "limit": 6}},
        "2. jobs": {"tool": "FindMatchAndEnrichJobs", "input": {
            "organization_ids": [orgs], "query": f"({cfg['jobs_query']}) AND hiring_period EQ '1yr'",
            "attributes": ["posted_date", "projects", "teams"], "limit": 6}},
        "3. only if jobs is empty": "drop hiring_period and pass --jobs-note older; still empty, "
        "drop the query and pass --jobs-note general",
        "4. only if no person matched": "run the person call again with people [{person_id}] of the "
        "best buyer from step 2, and pass it as --standin",
        "credits, about": credits(cfg),
    }, indent=1))  # fmt: skip


# ---------- saved runs ----------


def prune(x: Any) -> Any:
    """Drop nulls and empty input echoes: they are most of a response's size."""
    if isinstance(x, dict):
        return {k: v for k, v in ((k, prune(v)) for k, v in x.items() if k != "input") if v is not None}
    if isinstance(x, list):
        return [prune(v) for v in x]
    return x


def first(resp: dict | None, key: str, ok: str) -> dict | None:
    for row in (resp or {}).get(key) or []:
        if row.get(ok) or (row.get("attributes") or {}).get(ok):
            return row
    return None


def run_path(icp: str, email: str) -> Path:
    return Path(icp).resolve().parent / "runs" / (re.sub(r"[^a-z0-9]+", "-", email.lower()) + ".json")


def cmd_add(a: argparse.Namespace) -> None:
    cfg = checked(a.icp)
    ents, _ = entities(cfg)
    person = first(load(a.person), "people", "person_id") if a.person else None
    standin = first(load(a.standin), "people", "person_id") if a.standin and not person else None
    org = first(load(a.org), "organizations", "id")
    if not org:
        sys.exit("the org response has no matched company: run again with --company")
    got = [(e.get("type"), e.get("term")) for e in org.get("entities") or []]
    if got != [(e["type"], e["term"]) for e in ents]:
        sys.exit("the org response's entities don't match icp.json: use the call `calls` prints")
    row = {
        "email": a.email.lower(), "account": a.account or org["attributes"].get("name"),
        "outside": a.outside, "how": (a.how or "email") if person else None,
        "person": person, "standin": standin, "org": org,
        "buyers": {"people": (load(a.buyers).get("people") or [])} if a.buyers else None,
        "jobs": {"jobs": (load(a.jobs).get("jobs") or []), **({a.jobs_note: True} if a.jobs_note else {})}
        if a.jobs else None,
        "at": dt.datetime.now(dt.timezone.utc).isoformat(timespec="seconds"),
    }  # fmt: skip
    out = run_path(a.icp, a.email)
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(prune(row), ensure_ascii=False, indent=1))
    print(json.dumps({"saved": str(out), "person": bool(person), "company": row["account"]}))


def answered(cfg: dict, index: list[list[int]], run: dict) -> list[str]:
    """Labels of the ICP fields that found real evidence for this email."""
    hit = []
    attrs, rows = run["org"]["attributes"], run["org"].get("entities") or []
    for f, idx in zip(cfg["fields"], index, strict=True):
        m = f["measure"]
        if m["type"] == "account":
            found = attrs.get(m["attr"]) not in (None, "")
        else:
            found = any(rows[i].get(k) for i in idx for k in ("job_post_count", "people_count"))
        if found:
            hit.append(f["label"])
    return hit


def safe_json(x: Any) -> str:
    return json.dumps(x, ensure_ascii=False, separators=(",", ":")).replace("<", "\\u003c")


def cmd_build(a: argparse.Namespace) -> None:
    cfg = checked(a.icp)
    ents, index = entities(cfg)
    runs = [load(p) for p in sorted((Path(a.icp).resolve().parent / "runs").glob("*.json"))]
    notes = []
    order = {e.lower(): i for i, e in enumerate(cfg.get("examples") or [])}
    inside = [r for r in runs if not r.get("outside")]
    inside.sort(key=lambda r: order.get(r["email"], 99))
    if order.keys() - {r["email"] for r in runs}:
        notes.append(f"examples not run yet: {sorted(order.keys() - {r['email'] for r in runs})}")
    if len(inside) < 3:
        notes.append(f"{len(inside)} example email(s) loaded: aim for 3 to 5 from the top accounts")
    if not any(r.get("outside") for r in runs):
        notes.append("no test on an email outside the brief (add one with --outside)")
    seen: dict[str, int] = {f["label"]: 0 for f in cfg["fields"]}
    for r in runs:
        got = [(e.get("type"), e.get("term")) for e in r["org"].get("entities") or []]
        if got != [(e["type"], e["term"]) for e in ents]:
            sys.exit(f"{r['email']} was run with older ICP fields: run it again")
        for label in answered(cfg, index, r):
            seen[label] += 1
        if not r.get("person") and not r.get("outside"):
            notes.append(f"{r['email']}: no person matched, pick another example")
        if not (r.get("jobs") or {}).get("jobs"):
            notes.append(f"{r['email']}: no active initiatives")
        if not (r.get("buyers") or {}).get("people"):
            notes.append(f"{r['email']}: no other buyers found")
    disq = {f["label"] for f in cfg["fields"] if f["group"] == "disqualifier"}
    if runs:
        notes += [f"field '{k}' found nothing on any email: widen or replace it"
                  for k, n in seen.items() if not n and k not in disq]  # fmt: skip
    data = {
        **{k: cfg[k] for k in SHARED_KEYS if cfg.get(k)},
        "jobs_query": cfg["jobs_query"], "default_say": cfg["default_say"],
        "example": bool(cfg.get("example")), "routing": cfg.get("routing") or {},
        "fit": cfg.get("fit") or {}, "customers": [host(c) for c in cfg.get("customers") or []],
        "fields": [
            {**{k: f[k] for k in ("label", "why", "group", "measure", "strong", "say", "weight") if k in f},
             "idx": idx}
            for f, idx in zip(cfg["fields"], index, strict=True)
        ],
        "entities": ents, "icp_tech": icp_tech(cfg), "credits_per_email": round(credits(cfg), -1),
        "examples": [
            {"email": r["email"], "name": ((r.get("person") or {}).get("attributes") or {}).get("name"),
             "account": r["account"]} for r in inside
        ],
        "results": {r["email"]: {k: v for k, v in r.items() if k not in ("outside", "account")} for r in inside},
    }  # fmt: skip
    css, js = (ASSETS / "inbound-box.css").read_text(), (ASSETS / "inbound-box.js").read_text()
    page = (ASSETS / "inbound-page.html").read_text()
    for mark, text in (
        ("/*__INBOUND_CSS__*/", css), ("/*__INBOUND_JS__*/", js),
        ("/*__INBOUND_DATA__*/null", safe_json(data)),
        ("<title>Inbound enrichment</title>", f"<title>Sumble × {cfg['company']} inbound</title>"),
    ):  # fmt: skip
        assert page.count(mark) == 1, f"template should hold {mark} once"
        page = page.replace(mark, text)
    out = Path(a.out_dir or Path(a.icp).resolve().parent)
    (out / "inbound.html").write_text(page)
    (out / "inbound-box.json").write_text(json.dumps({"data": data, "css": css, "js": js}, ensure_ascii=False))
    for n in notes:
        print("warning:", n, file=sys.stderr)
    print(json.dumps({
        "page": str(out / "inbound.html"), "for_brief": str(out / "inbound-box.json"),
        "examples": [e["email"] for e in data["examples"]],
        "fields_with_evidence": {r["email"]: f"{len(answered(cfg, index, r))}/{len(ents and cfg['fields'])}" for r in runs},
        "declare": {"mcp": {"servers": [{"server": cfg.get("connector") or "Sumble", "tools": [
            "FindMatchAndEnrichPeople", "FindMatchAndEnrichOrganizations", "SearchPeople",
            "FindMatchAndEnrichJobs"]}]}},
        "warnings": len(notes),
    }, indent=1))  # fmt: skip


def main() -> None:
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = p.add_subparsers(required=True)

    def cmd(name: str, fn: Any, helps: str) -> argparse.ArgumentParser:
        s = sub.add_parser(name, help=helps)
        s.add_argument("--icp", required=True, help="icp.json")
        s.set_defaults(fn=fn)
        return s

    cmd("check", cmd_check, "validate icp.json")
    s = cmd("calls", cmd_calls, "print the Sumble calls for one email")
    s.add_argument("--email", required=True)
    s.add_argument("--company", help="company name, when the domain doesn't match one")
    s = cmd("add", cmd_add, "save one email's responses")
    s.add_argument("--email", required=True)
    s.add_argument("--person")
    s.add_argument("--standin", help="sender unknown: the same person call for the best buyer's person_id")
    s.add_argument("--org", required=True)
    s.add_argument("--buyers")
    s.add_argument("--jobs")
    s.add_argument("--account", help="account name to show on the example button")
    s.add_argument("--how", choices=("email", "name"), help="how the person was matched")
    s.add_argument("--jobs-note", choices=("older", "general"),
                   help="older: found only without the 1-year limit; general: found only without the query")
    s.add_argument("--outside", action="store_true", help="a test email: checked, not shown")
    s = cmd("build", cmd_build, "build the page and the brief box")
    s.add_argument("--out-dir")
    a = p.parse_args()
    a.fn(a)


if __name__ == "__main__":
    main()
