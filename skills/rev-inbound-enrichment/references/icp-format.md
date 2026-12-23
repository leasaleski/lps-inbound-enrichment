# icp.json

One file per company. `check` validates it. See `example-icp.json` (a made-up company).

| Key | What it is |
|---|---|
| `company`, `website` | Who the box is for. Never Sumble |
| `connector` | Name of the viewer's Sumble connector. Default "Sumble" |
| `icp.summary` | 2 or 3 sentences: what they sell, to whom, what they replace |
| `icp.sources` | 2 or more `{label, url}`, one on the company's own site. Not shown on the page |
| `customers` | Their customers' domains. An email from one goes to the account manager |
| `personas` | Who buys: `name`, `why`, `functions` (Sumble job functions), `titles` (words in a title), `levels` |
| `buyer_search` | One or two sentences describing the buyers, for people search |
| `jobs_query` | Sumble query for the initiatives that matter. No `hiring_period`: it is added |
| `default_say` | Reply line when no field has strong evidence |
| `related_tech` | Extra technology slugs to highlight on a person's profile |
| `routing` | Optional. Next step per result: `strong`, `fair`, `low`, `customer`, `out`, `unknown` |
| `fit` | Optional. Percent of the ICP score for `strong` (55) and `fair` (25) |
| `examples` | Example emails, best first |
| `fields` | 8 to 12, see below |

## A field

```json
{"label": "Runs a rival scheduler", "group": "fit", "weight": 2,
 "why": "Shown on the page: one line on why it matters to this company",
 "icp_line": "The line in the ICP or call notes it comes from. Not shown",
 "measure": {"type": "technology", "term": "a-slug"}, "strong": 3,
 "say": "I saw {account} runs ..."}
```

`group` is `fit`, `timing` or `disqualifier`. Mark growth, funding or size fields
`"generic": true` (2 at most).

| Measure | Reads | `strong` |
|---|---|---|
| `technology`, `term`: slug | Job posts in 12 months, then older posts and people | Recent posts for a match |
| `technology_category`, `term`: slug | Same, for a category | Same |
| `advanced_query`, `term`: `technology IN ('a','b')` | Same, for several tools at once | Same |
| `project`, `term`: slug | Job posts tied to an initiative | Same |
| `job_function`, `term`: name | People in the role now | People for a match |
| `account`, `attr` + `min`, `max`, `any_of` or `within_months` | A company fact | Not used |

Account attributes: `employee_count`, `industry`, `headquarters_country` (two letters),
`tags`, `jobs_count`, `funding_last_round_type`, `funding_last_round_date`,
`funding_last_round_raised`.

For a disqualifier, the measure describes what **rules an account out**: `{"attr":
"employee_count", "max": 19}` rules out companies under 20 people.

## Where good fields come from

| In the ICP or on a call | Field |
|---|---|
| "We replace X" | X in use, and how much |
| "We work on top of Y" | Y in use. If Y is required, its absence isn't proof: don't rule out on it |
| "They call us when Z starts" | Z as a project, in `timing` |
| "The team has to exist" | People in that role |
| "They build it themselves" | The in-house or open source tools they'd build with |
| "We can't sell to..." | Disqualifier: size, country, a system they can't integrate with |
| "I always check ... first" | That field, first, with `weight` 2 |

Sumble tracks a short list of projects, so many ideas have no slug. If `LookupProjects` finds
none, use the technologies or the role that go with the project instead.

Prefer one field covering several rival tools over one field per tool. Set `strong` so a
large company with two stray mentions shows "Some", not "Match".
