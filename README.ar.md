# JobHunt Crew — دليل المستخدم العربي (v0.7.0)

**JobHunt Crew** نظام محلي متعدد الوكلاء للبحث عن الوظائف وتخصيص السيرة الذاتية بصدق كامل وتوثيق كل معلومة، مع إيقاف الإجراء دائماً قبل زر **الإرسال النهائي (Submit)** لتبقى القرارات بيدك وحدك.

- **بدون اعتماديات خارجية:** يعمل على Node.js 18+ فقط (`dependencies: {}`, `devDependencies: {}`).
- **محلي بالكامل 100%:** كل بياناتك وسجل القرارات داخل `.crew/ledger.jsonl` على جهازك بدون قواعد بيانات سحابية أو تتبع.
- **مراجعة إنسانية وبوابة جاهزية موحّدة:** لا يقوم الوكيل أبداً بالضغط على زر التقديم النهائي ولا يتعامل مع كلمات المرور أو OTP أو نفاذ. جميع مسارات التقديم والتحزيم (CLI وMCP ولوحة التحكم وapply-pack) تتشارك بوابة `draftHash` صارمة تفشل مغلقاً عند أي تعديل أو نقص في التحقق.
- **عدم خصم عمر الإعلان إطلاقاً:** الوظائف المفتوحة القديمة لا يُخصم من تقييمها ولا تُخفى ولا تُغلق بسبب عمر النشر. تنبيهات المواعيد النهائية تعتمد حصرياً على التواريخ الصريحة المعلنة من جهة التوظيف.

## أبرز مزايا الإصدار v0.7.0
- **تحقق أشد صرامة من الحقائق (`verify-claims` + `skill-proof` + `story-provenance`):** رفض الوسوم غير المعروفة (`[C-99]`)، ربط كل جملة موسومة بالادعاء الموثّق (مع تسامح للترجمة بين العربية والإنجليزية)، عزل الادعاءات قيد التأكيد `[CONFIRM]` والادعاءات المخفية من المراجعة العمياء والتصدير، مطابقة دقيقة للأرقام والوحدات في قصص المقابلات (`80ms` ≠ `180ms`)، واكتشاف تضخيم المسميات أو اللغات.
- **تغطية أوسع للاكتشاف (23 مزوّداً عاماً + 23 كاشف ATS):** 16 نظام ATS (منها Greenhouse وLever وAshby وWorkday وSmartRecruiters وOracle Cloud وPinpoint وPersonio وRippling وDover وJazzHR) + 7 واجهات عامة للعمل عن بُعد (منها WeWorkRemotely وArbeitnow وThe Muse) مع تشخيص `crew coverage`.
- **التقاط محلي آمن بنقرة واحدة (`/capture`):** صفحة معاينة محلية معزولة بدون أسرار في الرابط وبدون CORS متساهل؛ لا يُحفظ أي إعلان إلا بعد تأكيدك المباشر (ويبقى في حالة `discovered`).
- **تحليلات ما بعد التقديم ورادار المواعيد النهائية:** ملخص أسبوعي تنفيذي بدون استهلاك Tokens (`crew intel digest`)، تحليل زمن الرفض وأسباب الاستبعاد (`crew intel latency|discards`) مع امتناع إحصائي عند `n < 5`، رادار المواعيد النهائية الصريحة (`/api/alerts`)، محلل وضوح الإعلان (`role-clarity`)، وتجميع الإعلانات المتشابهة (`jd-similarity`).
- **دعم عربي وسعودي أصيل (KSA / GCC):**
  - مراجعة عمياء (`BlindReviewPanel`) تدعم المسودات والإعلانات العربية الخالصة عبر التقطيع النصي Unicode.
  - تصدير سيرة ذاتية RTL أصلية (`arabic-rtl`) بصيغ `.docx` و`.pdf` و`.html` و`.tex` وJSON Resume v1.0.0 و`.txt` مع تمرير موافقة `allowAsk` عبر جميع الصيغ.
  - تدقيق الأسلوب البشري (`27 EN + 14 AR`)، وحاسبة عروض العمل السعودية (هيكلة 65/25/10، GOSI M/273، مكافأة نهاية الخدمة، فترة التجربة وعدم المنافسة).
  - حماية مسارات `/Users/...` و`C:\Users\...` الحرفية داخل `.pii-denylist` وتنقيح آمن للبيانات الشخصية.
- **توافق متعدد المنصات:** ملفات تعريف رسمية لـ Claude Code/Cowork وGemini CLI وCodex (`.codex-plugin/plugin.json`) وCursor (`.cursor-plugin/plugin.json`) مع إرشادات موحّدة في `rules/AGENTS.md` وملفات توجيه خفيفة (`CLAUDE.md`, `CODEX.md`, `GEMINI.md`, `KIMI.md`).

## أوامر البداية السريعة
```bash
node bin/crew.js demo                                     # تجربة كاملة بدون إنترنت
node bin/crew.js doctor --workspace <workspace>           # فحص سلامة بيئة العمل والسجل
node bin/crew.js skill-proof --workspace <ws>             # التحقق من إثبات كل مهارة بدليل موثّق
node bin/crew.js story-provenance --workspace <ws>        # فحص موثوقية قصص المقابلات STAR+R
node bin/crew.js intel digest --workspace <ws>            # ملخص أسبوعي تنفيذي بدون Tokens
node bin/crew.js intel latency --workspace <ws>           # تحليل زمن الرد والرفض (n >= 5)
node bin/crew.js intel discards --workspace <ws>          # تحليل أسباب الاستبعاد والإغلاق
node bin/crew.js role-clarity --job-id <id> --workspace <ws> # تقييم وضوح الإعلان (استشاري فقط)
node bin/crew.js jd-similarity --workspace <ws>           # اكتشاف الإعلانات المتشابهة (استشاري فقط)
node bin/crew.js coverage --workspace <ws>                # تغطية المزوّدات والكواشف وصحة البوابات
node bin/crew.js privacy scrub --file note.txt            # تنقيح البيانات الحساسة (أفضل جهد)
node bin/crew.js ui --workspace <workspace>               # تشغيل لوحة التحكم المحلية على 127.0.0.1
```

## الاختبارات والترخيص
- رخصة **MIT**. يتم التحقق عبر GitHub Actions على Windows وLinux وmacOS (Node 18 / 22 / 24) متضمناً فحوصات الصياغة والخصوصية والوحدات والاختبارات الطرفية وحزمة التوزيع.
- للتفاصيل الكاملة باللغة الإنجليزية راجع [`README.md`](README.md).
