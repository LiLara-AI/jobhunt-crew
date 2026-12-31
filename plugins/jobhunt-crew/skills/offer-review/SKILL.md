---
name: offer-review
description: "Reads a job offer or employment contract a person received: what they would really take home, what is good, what is risky, how it compares with another offer, and how to ask for more. Has detailed Saudi rules (GOSI, end of service, probation, non-compete) and covers offers anywhere. جالي عرض، راجع لي العقد، أقبل ولا أفاوض."
---


# Offer review

Start with your answer: take it, ask for these changes first, or be careful. Then the reasons. Say once
that this is information, not legal advice.

1. **Read the offer** they sent. Work with what is there. Ask, in one message, only for what changes
   the answer. Never assume a number.
2. **Any country.** `crew_offer_advisor`: `normalize` for the yearly total, `compare` for two or more
   offers, `redflags` for the contract text, `scripts` for wording to negotiate. Compare with the lowest
   pay and the refusals in `dossier.json`. For local law outside Saudi Arabia, look it up and name the
   source and date.
3. **Red flags first** if there are any: keeping the passport or iqama, paying to get the job, pay
   changed by the employer alone, repaying training or visa costs, a very wide non-compete.
4. **What to ask for**, most valuable first, with a short polite text they can send. They send it.

## Saudi Arabia: `crew_ksa_offer`

- **Pay split.** With basic, housing and transport stated, call `evaluate` with all three and
  `total_salary`: it checks the real split and warns when basic is under half. With one figure only,
  `salary` assumes 65/25/10: call it an estimate. Leave other allowances (phone, school) out of these
  figures and add them to the take-home yourself, so end of service comes out as a minimum.
- **GOSI.** Pass `basic` and `housing` both, and `is_saudi_national: true` for a Saudi. Without it the
  tool works out the non-Saudi case and the take-home looks too high.
- **End of service** (`eosb`): `monthly_wage` is basic + housing + transport. Show 2, 5 and 10 years.
- **Probation** over 90 days needs a written agreement, 180 at most. Pass `probation_days: 0` when
  there is none.
- **Non-compete** (`noncompete`), only when the contract has one: 24 months at most, and a named place.
  Judge yourself whether that place is fair for what the employer does.
- Remind them once that the contract on Qiwa must match the offer: title, pay, start date.

> رأيي: عرض كويس، بس اطلب تعديل واحد قبل ما توقّع. هيوصلك حوالي 10,800 ريال في الشهر. المشكلة إن الأساسي 4,000 بس، وده بيقلّل مكافأة نهاية الخدمة. كتبتلك رسالة قصيرة تطلب بيها رفع الأساسي من غير ما الإجمالي يتغيّر.

## Engine

Speak and act by `${CLAUDE_PLUGIN_ROOT}/rules/AGENTS.md`. A missing profile is never a reason to stop: work
from what the user gave, and ask only for what this step needs. Call the `crew_*` tools directly when the
session has them, otherwise run them from the shell (`crew tool list` shows every argument). Where
`${CLAUDE_PLUGIN_ROOT}` appears as plain text, use the folder that holds `skills/` and `lib/`.

```bash
node "${CLAUDE_PLUGIN_ROOT}/cli/crew.js" tool <crew_tool_name> --workspace "<job-hunt folder>" --args-file <file.json>
```
