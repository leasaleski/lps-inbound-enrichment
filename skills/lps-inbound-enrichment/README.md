# LPS inbound enrichment

Tell it which company it is for. It learns that company's ICP from Sumble, their website and
your calls and notes, then builds a box where **any inbound email** comes back answered: who
the person is, how the company fits the ICP, who else to reach, and a reply to send.

- Fields come from the company's own ICP, including what rules an account out.
- 3 to 5 real people from their top accounts are loaded to click through.
- Any other email runs live on the viewer's own Sumble account, about 100 to 150 credits.

Run it with `lps-account-brief` (1.4.0 or later) and it becomes the brief's Inbound tab.

Needs the Sumble MCP: https://docs.sumble.com/api/mcp. Live lookups need the page to be open
on claude.ai with the Sumble connector on.
