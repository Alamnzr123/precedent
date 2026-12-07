# Compliance & Responsible-Lending Rules (demo ruleset)

> Synthetic demo ruleset. Replace with your jurisdiction's actual consumer-protection and data-protection rules before any real-world use.

## Hard rules (Compliance Guard may VETO any asset that breaks these)
1. **No credit offers to customers in payment difficulty.** Segments ARREARS and DRIFTING never receive new-credit offers (Loyalty Top-Up, Welcome-Back). They may receive payment-support messages only.
2. **ARREARS customers are not in any marketing audience.** Service messages only.
3. **No threats, shaming, or implied consequences** (legal action, third-party contact, repossession) in any customer message.
4. **No sensitive details in message previews or subject lines.** Never state amounts owed or overdue status.
5. **Respect consent.** Never message on a channel the customer has not consented to.
6. **Contact window 08:00–20:00 local time.** At most one promotional message per customer per 7 days.
7. **Every promotional message includes a simple opt-out.**
8. **No guaranteed-approval claims.** Any financing offer says "subject to credit approval" and points to the total-cost information.
9. **Data minimisation.** Copy and channel agents work from segment briefs only — never from customer-level financial data.

## Review outcomes
- `APPROVE` — all rules satisfied.
- `REVISE` — fixable wording issue; Compliance Guard states the rule number and a suggested fix.
- `VETO` — the asset or audience choice breaks a hard rule (e.g., a credit offer aimed at DRIFTING). The decision and rule number are written to the trace.
