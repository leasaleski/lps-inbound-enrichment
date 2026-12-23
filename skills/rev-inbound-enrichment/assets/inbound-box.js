/* Inbound enrichment box. Works on its own page and inside rev-account-brief.
   Every email goes through the same steps, whether it was run ahead of time (DATA.results)
   or is typed in now, which calls the viewer's own Sumble connector from the page. */
window.InboundBox = (() => {
  const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const num = n => typeof n === "number" ? n.toLocaleString("en-US") : "";
  const plural = (n, one, many) => `${num(n)} ${n === 1 ? one : many || one + "s"}`;
  const link = (html, url, tip) => /^https:\/\//.test(url || "") ? `<a href="${esc(url)}" target="_blank" rel="noopener"${tip ? ` title="${esc(tip)}"` : ""}>${html}</a>` : html;
  const muted = s => `<span class="muted">${s}</span>`;
  const FREE = new Set(["gmail.com", "googlemail.com", "yahoo.com", "outlook.com", "hotmail.com", "live.com", "msn.com", "icloud.com", "me.com", "mac.com", "aol.com", "proton.me", "protonmail.com", "gmx.com", "mail.com", "zoho.com", "qq.com", "163.com"]);
  const SHARED = new Set(["info", "sales", "hello", "contact", "support", "admin", "team", "office", "marketing", "hr", "jobs", "careers", "help", "billing", "press"]);
  const PERSON_ATTRS = ["name", "job_title", "job_function", "job_level", "location", "linkedin_url", "current_employer", "technologies"];
  const REL = { direction: ["managers", "direct_reports"], attributes: ["name", "job_title", "job_level"] };
  const ORG_ATTRS = ["employee_count", "industry", "jobs_count", "headquarters_country", "tags", "funding_last_round_type", "funding_last_round_date", "funding_last_round_raised"];
  const REASON = "Inbound enrichment: look up the person and company behind an inbound email";
  const country = c => { try { return new Intl.DisplayNames(["en"], { type: "region" }).of(c) || c; } catch { return c || ""; } };
  const day = d => { const t = new Date(d); return isNaN(t) ? "" : t.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" }); };
  const month = d => { const m = /^(\d{4})-(\d{2})/.exec(d || ""); return m ? new Date(+m[1], +m[2] - 1, 1).toLocaleDateString("en-US", { month: "short", year: "numeric" }) : ""; };
  const yearAgo = () => { const d = new Date(); d.setFullYear(d.getFullYear() - 1); return d.toISOString().slice(0, 10); };

  /* ---------- what an email tells us before any lookup ---------- */
  function parse(raw) {
    const email = String(raw || "").trim().toLowerCase();
    const m = email.match(/^([^@\s]+)@([a-z0-9-]+(?:\.[a-z0-9-]+)+)$/);
    if (!m) return null;
    const local = m[1].split("+")[0], domain = m[2];
    const bits = local.split(/[._-]/).filter(x => /^[a-z]{2,}$/.test(x));
    const cap = s => s[0].toUpperCase() + s.slice(1);
    return { email, domain, free: FREE.has(domain), shared: SHARED.has(local),
      guess: !SHARED.has(local) && bits.length === 2 ? bits.map(cap).join(" ") : null };
  }

  /* ---------- live lookup through the viewer's Sumble connector ---------- */
  let mcpReady;
  async function sumble(DATA) {
    mcpReady ||= (async () => {
      const mcp = window.claude?.use ? await window.claude.use("mcp") : null;
      return mcp ? { mcp, server: DATA.connector || "Sumble" } : null;
    })();
    return mcpReady;
  }
  const wait = ms => new Promise(r => setTimeout(r, ms));
  function body(res) {
    if (res?.payload && typeof res.payload === "object") return res.payload;
    for (const b of res?.content || []) { try { return JSON.parse(b.text); } catch { /* next block */ } }
    return res?.payload ?? {};
  }
  async function call(cx, tool, input) {
    const run = async inp => {
      try { return body(await cx.mcp.callTool(cx.server, tool, inp, { cache: false })); }
      catch (e) {
        if (!e?.retryable) throw e;
        await wait(Math.min(e.retryAfterMs || 1500, 10000));
        return body(await cx.mcp.callTool(cx.server, tool, inp, { cache: false }));
      }
    };
    let out = await run({ reason: REASON, ...input });
    let spent = out.credits_used || 0;
    // People lookups can run in the background: keep asking for the same request.
    for (let i = 0; i < 12 && out.status === "running" && out.request_id; i++) {
      out = await run({ reason: REASON, request_id: out.request_id });
      spent += out.credits_used || 0;
    }
    if (out.status === "running") throw { code: "slow", message: "Sumble is still looking. Try again in a minute." };
    if (out.status === "failed" || out.error) throw { code: "tool_error", message: out.error?.message || "The lookup failed." };
    cx.spent += spent;
    return out;
  }
  const entities = DATA => DATA.entities.map(({ since, ...e }) => since ? { ...e, since: yearAgo() } : e);
  const hit = r => r?.people?.find(p => p.person_id) || null;
  const org1 = r => r?.organizations?.find(o => o.attributes?.id) || null;

  async function lookup(DATA, p, opts, step) {
    const base = await sumble(DATA);
    if (!base) throw { code: "no_connector" };
    const cx = { ...base, spent: 0 }, errs = {};
    const safe = (k, pr) => pr.catch(e => { errs[k] = e; return null; });
    const findOrg = o => call(cx, "FindMatchAndEnrichOrganizations", { organizations: [o], attributes: ORG_ATTRS, entities: entities(DATA) }).then(org1);
    step("Finding the person and the company");
    const own = opts.company ? (/\.[a-z]{2,}$/i.test(opts.company) && !/\s/.test(opts.company) ? { url: opts.company } : { name: opts.company }) : p.free ? null : { url: p.domain };
    let [person, org] = await Promise.all([
      p.shared ? null : safe("person", call(cx, "FindMatchAndEnrichPeople", { people: [{ email: p.email }], attributes: PERSON_ATTRS, related_people: REL }).then(hit)),
      own ? safe("org", findOrg(own)) : null,
    ]);
    let how = person ? "email" : null;
    if (!person && p.guess && (own || org)) {
      const who = org ? { company_domain: org.attributes.url || p.domain, company_name: org.attributes.name } : { company_domain: p.domain };
      person = await safe("person", call(cx, "FindMatchAndEnrichPeople", { people: [{ name: p.guess, ...who }], attributes: PERSON_ATTRS, related_people: REL }).then(hit));
      if (person) how = "name";
    }
    // mail.acme.co.uk and similar: drop the first label once.
    if (!org && !p.free && !opts.company && p.domain.split(".").length > 2) org = await safe("org", findOrg({ url: p.domain.split(".").slice(1).join(".") }));
    const emp = person?.attributes?.current_employer;
    if (!org && emp?.organization_id) org = await safe("org", findOrg({ id: emp.organization_id }));
    let buyers = null, jobs = null;
    if (org) {
      step(`Reading ${org.attributes.name} against ${DATA.company}'s ICP`);
      const id = [org.attributes.id];
      const jobQ = (query, limit) => call(cx, "FindMatchAndEnrichJobs", { organization_ids: id, ...(query ? { query } : {}), attributes: ["posted_date", "projects", "teams"], limit });
      [buyers, jobs] = await Promise.all([
        safe("buyers", call(cx, "SearchPeople", { organization_ids: id, search: DATA.buyer_search, attributes: ["job_title", "job_level", "job_function"], limit: 6 })),
        safe("jobs", (async () => {
          let j = await jobQ(`(${DATA.jobs_query}) AND hiring_period EQ '1yr'`, 6);
          if (!j.jobs?.length) j = { ...(await jobQ(DATA.jobs_query, 4)), older: true };
          if (!j.jobs?.length) j = { ...(await jobQ(null, 3)), general: true };
          return j;
        })()),
      ]);
    }
    // Sender unknown: profile the best buyer there, so the rep still has someone to call.
    let standin = null;
    const best = !person && rankBuyers(DATA, buyers, null)[0]?.x;
    if (best) {
      step(`Finding the best person to reach at ${org.attributes.name}`);
      standin = await safe("standin", call(cx, "FindMatchAndEnrichPeople", { people: [{ person_id: best.person_id }], attributes: PERSON_ATTRS, related_people: REL }).then(hit));
    }
    return { email: p.email, person, standin, how, org, buyers, jobs, at: new Date().toISOString(), credits: cx.spent, live: true,
      errs: Object.fromEntries(Object.entries(errs).map(([k, e]) => [k, { code: e?.code, message: e?.message }])) };
  }

  /* ---------- the ICP read: every field gets an answer ---------- */
  // state: match | some | none | out | unknown
  function readField(f, org, DATA) {
    const a = org?.attributes;
    if (!a) return { state: "unknown", text: "Needs a company match" };
    const m = f.measure;
    if (m.type === "account") {
      const v = a[m.attr];
      const shown = m.attr === "headquarters_country" ? country(v) : m.attr === "funding_last_round_date" ? day(v)
        : Array.isArray(v) ? (m.any_of || []).filter(x => v.includes(x)).map(x => x.replace(/^(is|org_type)_/, "").replace(/_/g, " ")).join(", ") : typeof v === "number" ? num(v) : v;
      if (v == null || v === "") return { state: "unknown", text: m.missing || "Not published for this company" };
      const ok = m.any_of ? (Array.isArray(v) ? m.any_of.some(x => v.includes(x)) : m.any_of.includes(v))
        : m.within_months ? (Date.now() - new Date(v)) / 2.63e9 <= m.within_months
        : (m.min == null || v >= m.min) && (m.max == null || v <= m.max);
      const unit = m.attr === "employee_count" ? " employees" : "";
      if (f.group === "disqualifier") return ok ? { state: "out", text: `${shown || "Yes"}${unit}`, url: a.sumble_url } : { state: "match", text: `Clear: ${shown || "does not apply"}${shown ? unit : ""}`, url: a.sumble_url };
      return { state: ok ? "match" : "none", text: `${shown || "No"}${unit}`, url: a.sumble_url };
    }
    const [r, all] = f.idx.map(i => (org.entities || [])[i] || {});
    if (m.type === "job_function") {
      const n = r.people_count ?? 0;
      const state = f.group === "disqualifier" ? (n >= f.strong ? "out" : "match") : n >= f.strong ? "match" : n > 0 ? "some" : "none";
      return { state, n, url: r.people_count_url, text: n ? `${plural(n, "person", "people")} in this role` : "Nobody seen in this role" };
    }
    const recent = r.job_post_count ?? 0, ever = Math.max(all?.job_post_count ?? 0, recent), ppl = all?.people_count ?? 0;
    const bits = [];
    if (recent) bits.push(link(plural(recent, "job post") + " in 12 months", r.job_post_count_url));
    else if (ever) bits.push(link(plural(ever, "older job post"), all.job_post_count_url));
    if (ppl) bits.push(link(plural(ppl, "person lists it", "people list it"), all.people_count_url));
    const seen = a.jobs_count ?? 0;
    const none = seen < 30 ? `No sign yet, but Sumble has only ${plural(seen, "job post")} for this company` : `No sign in ${num(seen)} job posts`;
    if (f.group === "disqualifier") {
      if (recent >= f.strong) return { state: "out", html: bits.join(" · ") };
      return { state: "match", html: `Clear${bits.length ? ": only " + bits.join(" · ") : `. ${esc(none)}`}` };
    }
    if (!bits.length) return { state: seen < 30 ? "unknown" : "none", text: none };
    return { state: recent >= f.strong ? "match" : "some", recent, html: bits.join(" · ") };
  }
  function personaOf(attr, DATA) {
    if (!attr) return null;
    const t = ` ${String(attr.job_title || "").toLowerCase()} `;
    return DATA.personas.map(p => {
      const fn = (p.functions || []).includes(attr.job_function), ti = (p.titles || []).some(w => t.includes(w.toLowerCase()));
      const lv = !(p.levels || []).length || p.levels.includes(attr.job_level);
      return { p, on: fn || ti, senior: lv, s: (fn ? 2 : 0) + (ti ? 2 : 0) + (lv ? 1 : 0) };
    }).filter(x => x.on).sort((x, y) => y.s - x.s)[0] || null;
  }
  const rankBuyers = (DATA, buyers, skip) => (buyers?.people || []).filter(x => x.person_id && x.person_id !== skip)
    .map(x => ({ x, m: personaOf(x.attributes, DATA) })).sort((x, y) => (y.m?.s || 0) - (x.m?.s || 0));
  function judge(DATA, r, p) {
    const fields = DATA.fields.map(f => ({ f, ...readField(f, r.org, DATA) }));
    const scored = fields.filter(x => x.f.group !== "disqualifier");
    const max = scored.reduce((s, x) => s + (x.f.weight || 1), 0) || 1;
    const got = scored.reduce((s, x) => s + (x.f.weight || 1) * ({ match: 1, some: 0.5 }[x.state] || 0), 0);
    const out = fields.filter(x => x.state === "out");
    const persona = personaOf(r.person?.attributes, DATA);
    const cust = !!r.org && (DATA.customers || []).some(d => d === p.domain || d === (r.org.attributes.url || "").replace(/^www\./, ""));
    const pct = Math.round(100 * got / max), hot = DATA.fit?.strong ?? 55, warm = DATA.fit?.fair ?? 25;
    const level = !r.org ? "unknown" : cust ? "customer" : out.length ? "out" : pct >= hot ? "strong" : pct >= warm ? "fair" : "low";
    const label = { unknown: "Not scored yet", customer: "Already a customer", out: "Ruled out", strong: "Strong fit", fair: "Fair fit", low: "Low fit" }[level];
    const route = { ...{ strong: "Account owner, call today", fair: "SDR, personal reply today", low: "Nurture, check again in 30 days", customer: "Account manager", out: "Nurture, do not prioritize", unknown: "Ask for the company, then run again" }, ...(DATA.routing || {}) }[level];
    return { fields, matches: scored.filter(x => x.state === "match"), total: scored.length, pct, out, persona, level, label, route };
  }

  /* ---------- drawing ---------- */
  const PILL = { match: ["yes", "Match"], some: ["part", "Some"], none: ["no", "No sign"], out: ["bad", "Rules out"], unknown: ["na", "Unknown"] };
  const pill = (x) => { const [c, t] = PILL[x.state]; return `<span class="ibx-pill ${c}">${x.f.group === "disqualifier" && x.state === "match" ? "Clear" : t}</span>`; };
  const table = (title, side, rows) => `<div class="panel"><div class="panel-h"><h3>${title}</h3>${side ? `<span class="muted small">${side}</span>` : ""}</div><div class="tscroll"><table class="ibx-t"><tbody>${rows.map(([k, v]) => `<tr><td>${k}</td><td>${v}</td></tr>`).join("")}</tbody></table></div></div>`;
  const who = (x, extra) => `${link(`<b>${esc(x.attributes?.name || "Name not public")}</b>`, x.sumble_url)}${x.attributes?.job_title ? ` · ${esc(x.attributes.job_title)}` : ""}${extra || ""}`;

  function initiatives(r) {
    const seen = new Map();
    for (const j of r.jobs?.jobs || []) {
      const t = j.attributes || {}, team = t.teams?.[0];
      const list = t.projects?.length ? t.projects : [{ name: `Hiring: ${t.title}`, goal: null }];
      for (const pr of list) if (!seen.has(pr.name)) seen.set(pr.name, { name: pr.name, goal: pr.goal, title: t.title, url: j.sumble_url, date: t.posted_date, team });
    }
    return [...seen.values()].slice(0, 4);
  }
  function reply(DATA, r, j) {
    const first = (r.person?.attributes?.name || parse(r.email)?.guess || "there").split(" ")[0];
    const top = j.matches.find(x => x.f.say) || j.fields.find(x => x.state === "some" && x.recent && x.f.say);
    const co = r.org?.attributes?.name;
    const say = s => s.replace(/\{account\}/g, co || "your team");
    if (j.level === "customer") return `Hi ${first},\n\nThanks for getting in touch. ${co} already works with us, so I've brought in your account team and they'll reply today.\n\nBest,`;
    const mid = top ? say(top.f.say) : say(DATA.default_say);
    const ask = j.persona && !j.persona.senior && !r.how?.startsWith("name") ? "Would it help to bring whoever owns this decision along too?" : "Are you free for 20 minutes this week?";
    return `Hi ${first},\n\nThanks for getting in touch. ${mid}\n\n${ask}\n\nBest,`;
  }

  function draw(out, DATA, r, p, hooks) {
    const j = judge(DATA, r, p), a = r.org?.attributes, pa = r.person?.attributes, co = esc(DATA.company);
    const err = r.errs || {};
    const nextBuyer = rankBuyers(DATA, r.buyers, (r.person || r.standin)?.person_id).slice(0, 4);
    const steps = [
      [pa ? (r.how === "name" ? "warn" : "ok") : "warn", "Person", pa ? pa.name : p.shared ? "Shared inbox" : "Not identified"],
      [a ? "ok" : "warn", "Company", a ? a.name : "Not matched"],
      [["strong", "customer"].includes(j.level) ? "ok" : j.level === "unknown" ? "off" : "warn", `Fit to ${DATA.company}`, j.label],
      [j.persona ? "ok" : pa ? "warn" : "off", "Buyer", j.persona ? j.persona.p.name : pa ? "Not a usual buyer" : r.standin ? `Reach ${r.standin.attributes.name}` : nextBuyer.length ? "See who to reach" : "Unknown"],
      [a ? "ok" : "warn", "Next step", j.route],
    ];
    const lead = pa ? pa.name : p.guess ? `${esc(p.guess)} ${muted("(read from the address, not confirmed)")}` : null;
    const emp = pa?.current_employer, moved = emp && a && emp.organization_id !== a.id;
    const noPerson = p.shared ? "Shared inbox, no single person" : err.person ? `Lookup failed: ${esc(err.person.message || "try again")}` : "Sumble has no profile for this address";
    const personaText = m => `<span class="ibx-pill yes">${esc(m.p.name)}</span> ${esc(m.p.why || "")}${m.senior ? "" : ` ${muted("Below the usual decision level, so treat as a way in.")}`}`;
    const personaRow = j.persona ? personaText(j.persona)
      : `${muted(`Not one of ${co}'s usual buyers.`)} ${nextBuyer[0] ? `Closest here: ${who(nextBuyer[0].x)}` : ""}`;
    // The same rows describe the sender, or the best buyer when the sender is unknown.
    const profile = (x, persona, sender) => {
      const t = x.attributes, job = t.current_employer;
      const mine = (t.technologies || []).filter(k => DATA.icp_tech.includes(k.slug)), rel = x.related_people || {};
      const up = (rel.managers || []).slice(0, 2).reverse(), down = (rel.direct_reports || []).slice(0, 3);
      return [
        ["Name", `${link(esc(t.name), x.sumble_url)}${t.linkedin_url ? ` · ${link("LinkedIn", t.linkedin_url)}` : ""}${sender && r.how === "name" ? ` ${muted("(matched on name and company, check it's them)")}` : ""}`],
        ["Title", esc(t.job_title || "Not listed on their profile")],
        ["Level and team", esc([t.job_level, t.job_function].filter(Boolean).join(" · ") || "Not listed on their profile")],
        ["Location", esc(t.location || "Not listed on their profile")],
        ["At the company since", esc(month(job?.start_date) || "Not listed on their profile")],
        [`Fit as a ${co} buyer`, persona],
        ["Relevant skills", mine.length ? mine.map(k => `<span class="tag">${esc(k.name)}</span>`).join("") : muted(`None of the tools ${co} cares about are on their profile`)],
        ["Place in the org", `<ul class="ibx-org">${up.map(k => `<li>${who(k)}</li>`).join("")}<li class="me">${who(x)}${sender ? ' <span class="ibx-pill yes">Wrote in</span>' : ""}</li>${down.map(k => `<li class="sub">${who(k)}</li>`).join("")}</ul>${up.length + down.length ? muted("Inferred from titles and teams, not confirmed reporting lines.") : muted("No one mapped directly above or below them.")}`],
      ];
    };
    const emailRow = ["Email", esc(p.email)];
    let person = pa ? [emailRow, ...profile(r.person, personaRow, true)]
      : [emailRow, ["Name", lead ? `${lead}<div class="muted small">${noPerson}</div>` : muted(noPerson)]];
    if (!pa && !r.standin && nextBuyer[0]) person.push(["Best person to reach", who(nextBuyer[0].x)]);
    const sm = r.standin && personaOf(r.standin.attributes, DATA);
    const standin = !pa && r.standin ? profile(r.standin, sm ? personaText(sm) : muted("Closest match to the usual buyers"), false) : null;
    if (moved) person.splice(3, 0, ["Employer check", `<span class="ibx-pill part">Check</span> Their profile now shows ${link(esc(emp.name), emp.sumble_url)}, not ${esc(a.name)}`]);
    const f$ = v => v >= 1e9 ? `$${(v / 1e9).toFixed(1)}B` : v >= 1e6 ? `$${Math.round(v / 1e6)}M` : `$${num(v)}`;
    const company = a ? [
      ["Company", `${link(esc(a.name), a.sumble_url)} · ${esc(a.url || p.domain)}`],
      ["Industry and size", `${esc(a.industry || "Industry not listed")} · ${a.employee_count ? plural(a.employee_count, "employee") : "size not published"}`],
      ["Headquarters", esc(a.headquarters_country ? country(a.headquarters_country) : "Not listed")],
      ["Funding", a.funding_last_round_type ? `${esc(a.funding_last_round_type.replace(/_/g, " ").replace(/^./, c => c.toUpperCase()))}${a.funding_last_round_raised ? ` · ${f$(a.funding_last_round_raised)}` : ""}${a.funding_last_round_date ? ` · ${day(a.funding_last_round_date)}` : ""}` : (a.tags || []).includes("is_public_company") ? "Public company" : (a.tags || []).includes("is_private_equity_owned") ? "Private equity owned" : "No funding round on record"],
      ...((hooks.accountRows && hooks.accountRows(a, p)) || []),
    ] : null;
    const icp = j.fields.map(x => `<tr><td><b>${esc(x.f.label)}</b><div class="muted small">${esc(x.f.why)}</div></td><td>${pill(x)}</td><td>${x.html || link(esc(x.text), x.url)}</td></tr>`).join("");
    const ini = initiatives(r);
    const iniNote = r.jobs?.general ? `Nothing tied to ${co}'s ICP yet, so these are their latest posts` : r.jobs?.older ? "From posts older than 12 months" : `From job posts tied to ${co}'s ICP`;
    out.innerHTML = `<div class="ibx-out">
      <div class="flow">${steps.map(([s, k, v]) => `<div class="step ${s}"><span class="st">${s === "ok" ? "✓" : s === "warn" ? "!" : "–"} ${esc(k)}</span><b>${esc(v)}</b></div>`).join("")}</div>
      ${!a ? `<div class="note"><b>${p.free ? "This is a personal address, so it doesn't say where they work." : `Sumble has no company for ${esc(p.domain)}.`}</b> ${err.org ? esc(err.org.message || "") + " " : ""}Add the company name or website and run it again to fill in the ICP fields.
        <form class="ibform ibx-co"><input name="co" id="ibx-company" placeholder="Company name or website" aria-label="Company name or website" required><button class="btn primary" type="submit">Run with company</button></form></div>` : ""}
      <div class="panel"><div class="panel-h"><h3>What matters to ${co}</h3><span class="muted small">${a ? `${j.label}: ${j.matches.length} of ${j.total} ICP fields match${j.out.length ? `, ruled out by ${esc(j.out.map(x => x.f.label.toLowerCase()).join(" and "))}` : ""}` : "Fills in once the company is matched"}</span></div>
        <div class="tscroll"><table class="ibx-t ibx-icp"><thead><tr><th>ICP field</th><th>Read</th><th>${a ? esc(a.name) : "Evidence"}</th></tr></thead><tbody>${icp}</tbody></table></div></div>
      ${table("Person", "", person)}
      ${standin ? table("Best person to reach", `The sender isn't in Sumble, so this is the closest buyer at ${esc(a.name)}`, standin) : ""}
      ${company ? table("Company", "", company) : ""}
      ${a ? table("Active initiatives", iniNote, ini.length ? ini.map(i => [esc(i.name), `${i.goal ? esc(i.goal) + " " : ""}<div class="muted small">${link(esc(i.title), i.url)}${i.date ? ` · posted ${day(i.date)}` : ""}${i.team ? ` · ${link(esc(i.team.name), i.team.sumble_url)}` : ""}</div>`]) : [["None found", muted(err.jobs ? `Lookup failed: ${esc(err.jobs.message || "try again")}` : "Sumble has no job posts for this company")]]) : ""}
      ${a ? table("Who else to reach", `People at ${esc(a.name)} who match ${co}'s buyers`, nextBuyer.length ? nextBuyer.map(({ x, m }) => [m ? esc(m.p.name) : "Related role", who(x)]) : [["None found", muted(err.buyers ? `Lookup failed: ${esc(err.buyers.message || "try again")}` : "Sumble has no matching people at this company")]]) : ""}
      <div class="panel"><div class="panel-h"><h3>Next step</h3><span class="muted small">${esc(j.route)}</span></div><div class="panel-b"><div class="reply">${esc(reply(DATA, r, j))}</div><div style="margin-top:10px"><button class="btn sm" data-copy>Copy reply</button> ${hooks.after && a ? hooks.after(a, p) : ""}</div></div></div>
      <p class="muted small">${r.live ? `Looked up in Sumble just now${r.credits ? ` · ${r.credits} credits` : ""}` : `Looked up in Sumble on ${day(r.at)}`}. Every linked value opens its evidence.</p>
    </div>`;
    out.querySelector("[data-copy]").onclick = e => {
      const box = out.querySelector(".reply"), b = e.currentTarget;
      navigator.clipboard.writeText(box.textContent).then(() => b.textContent = "Copied", () => { const s = getSelection(), g = document.createRange(); g.selectNodeContents(box); s.removeAllRanges(); s.addRange(g); b.textContent = "Selected, press Copy"; });
    };
    return j;
  }

  const FAIL = (e, DATA, p) => {
    const s = esc(DATA.connector || "Sumble");
    const ask = `<div class="ibx-cmd"><code>/rev-inbound-enrichment ${esc(p.email)}</code><button class="btn sm" data-cmd>Copy</button></div>`;
    const m = {
      no_connector: `This view can't reach Sumble. Open the page on claude.ai with the ${s} connector on, or have Claude run it and add it here:${ask}`,
      server_not_connected: `The ${s} connector isn't on for your Claude account. Add it in Settings, Connectors, then run this again.`,
      needs_reauth: `Your ${s} connector needs signing in again. Reconnect it in Settings, Connectors, then run this again.`,
      selection_required: `You have more than one ${s} connector. Choose which one this page should use, then run this again.`,
      approval_required: `This page needs your OK to use ${s}. Run it again and choose Allow.`,
      consent_required: `This page needs your OK to use ${s}. Run it again and choose Allow.`,
      not_in_manifest: `${s} isn't allowed on this page. Reload, run it again and choose Allow.`,
      blocked_by_policy: `This ${s} lookup isn't available on your account.`,
    };
    return m[e?.code] || (["not_granted", "capability_disabled", "capability_removed", "held_export"].includes(e?.code) ? (e.message ? esc(e.message) : m.no_connector) : `The lookup didn't finish. ${esc(e?.message || "Try again in a minute.")}`);
  };

  function mount(el, DATA, hooks = {}) {
    const done = {};
    let turn = 0;
    const ex = DATA.examples || [];
    el.innerHTML = `<div class="ibx">
      <div style="display:flex;flex-direction:column;gap:6px"><h1>Inbound enrichment</h1>
      <p class="lede">Paste any inbound email. It's looked up in Sumble and read against ${esc(DATA.company)}'s ICP: does the company fit, is this person a buyer, and what to do next.</p></div>
      <form class="ibform" data-f><input type="email" id="ibx-email" placeholder="name@company.com" aria-label="Inbound email" required><button class="btn primary" type="submit">Enrich</button></form>
      ${ex.length ? `<div class="examples"><span class="muted small">From your top accounts:</span>${ex.map(e => `<button type="button" data-ex="${esc(e.email)}">${esc(e.name || e.email)}${e.account ? `, ${esc(e.account)}` : ""}</button>`).join("")}</div>` : ""}
      <p class="muted small">Any other email runs live on your own Sumble account, about ${DATA.credits_per_email} credits each.</p>
      <div data-out aria-live="polite"></div></div>`;
    const input = el.querySelector("#ibx-email"), out = el.querySelector("[data-out]");
    async function run(raw, opts = {}) {
      const p = parse(raw), me = ++turn;
      if (!p) { out.innerHTML = `<p class="note">That doesn't look like an email address. Check for a missing @ or domain.</p>`; return; }
      input.value = p.email;
      const key = p.email + "|" + (opts.company || "");
      let r = done[key] || (!opts.company && DATA.results[p.email]);
      const show = () => {
        draw(out, DATA, r, p, hooks);
        const co = out.querySelector(".ibx-co");
        if (co) co.onsubmit = e => { e.preventDefault(); run(p.email, { company: co.elements.co.value.trim() }); };
      };
      if (!r) {
        const step = t => { if (me === turn) out.innerHTML = `<p class="note ibx-wait"><span class="ibx-spin"></span>${esc(t)}…</p>`; };
        step("Connecting to Sumble");
        try {
          r = await lookup(DATA, p, opts, step);
          const e = Object.values(r.errs);
          if (!r.org && !r.person && e.length) throw e[0];
          done[key] = r;
        } catch (e) {
          if (me !== turn) return;
          out.innerHTML = `<div class="note">${FAIL(e, DATA, p)}</div>`;
          const b = out.querySelector("[data-cmd]");
          if (b) b.onclick = () => navigator.clipboard.writeText(b.previousElementSibling.textContent).then(() => b.textContent = "Copied", () => {});
          return;
        }
      }
      if (me === turn) show();
    }
    el.querySelector("[data-f]").onsubmit = e => { e.preventDefault(); run(input.value); };
    el.querySelectorAll("[data-ex]").forEach(b => b.onclick = () => run(b.dataset.ex));
    if (ex[0]) run(ex[0].email);
    return { run };
  }
  return { mount, parse, judge, readField, lookup };
})();
