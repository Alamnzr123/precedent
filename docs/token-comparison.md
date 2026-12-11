# Token comparison: Meko context vs stuffing the prompt

Generated 2026-12-11T12:30:29.994Z by `npm run tokens` from the live campaign-ops data. Model: openai/gpt-oss-120b.
Counted rows are the input tokens reported by the LLM API for that exact prompt. Estimated rows were never sent
(raw data does not fit, and customer data must not leave the vault); they use the measured ratio of
0.324 tokens per character.

| Call | Context | Input tokens | How | Note |
|---|---|---:|---|---|
| Strategist, cycle 2 plan | Meko: promoted precedents + brand-kit chunks | 1,297 | counted by the LLM API | 7 promoted precedents only; 4 candidates never enter the prompt |
|  | Stuffed: whole kit + all precedents + lever stats | 5,927 | counted by the LLM API | 4.6x the Meko prompt; candidates and challenged rows included |
|  | Stuffed: whole kit + raw cycle-1 sends | 330,043 | estimated, never sent | 14,767 sends; 254.5x the Meko prompt |
| Copywriter, cycle 2 drafts | Meko: brand-kit chunks + briefs, no customer data | 1,359 | counted by the LLM API | customer-vault is not in its contract |
|  | Stuffed: whole kit + briefs (no customers) | 1,520 | counted by the LLM API | the brand kit is small, so retrieval saves little here |
|  | Stuffed: + the audience's customer records | 815,171 | estimated, never sent (customer data) | 23,473 customer records with names and phone numbers in the prompt; 599.8x the Meko prompt |

What this shows:
- The Strategist reads 7 human-promoted precedents from Meko shared memory instead of the whole history. Candidates (4) and the raw 14,767 sends stay out of the prompt.
- The Copywriter never receives customer records: Meko refuses customer-vault for its user (see `npm run gate:probe`). Stuffing the audience's records would add 813,651 tokens of personal data to every call.
- Where the source is small (the brand kit), retrieval saves little. The saving comes from memory (precedents instead of history) and from the gate (no customer data), not from chunking alone.
