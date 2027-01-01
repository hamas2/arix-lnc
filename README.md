# Arix LNC Gateway

بوابة API عربية متوافقة مع OpenAI، تعمل على Cloudflare Pages Functions وتوجّه الطلبات إلى نماذج Arix عبر خوادم Ollama خارجية.

## ما الذي يقدمه المشروع؟

- إنشاء وإلغاء مفاتيح API من لوحة إدارة محمية.
- تخزين بصمة المفتاح في Cloudflare D1 فقط؛ المفتاح الكامل يظهر مرة واحدة عند إنشائه.
- `GET /v1/models` لعرض أسماء Arix العامة.
- `POST /v1/chat/completions` بصيغة OpenAI، مع دعم `stream: true`.
- توافق الوكلاء: `tools` و`tool_choice` ونتائج `tool_calls` في Chat، و`function_call` في Responses.
- واجهة عربية RTL متجاوبة تعمل من مجلد `public`.

الأسماء العامة لا تكشف أسماء النماذج الداخلية:

`arix-nova-v1`, `arix-forge-v1`, `arix-orbit-v1`, `arix-halo-v1`, `arix-pulse-v1`, `arix-vertex-v1`.

تستخدم هذه الأسماء الآن قناة DarkPs WebSocket السريعة مع التوزيع التالي: Nova على DeepSeek R1، Forge على DeepSeek V3، Orbit على Gemini Flash Lite، Halo على Grok Fast، Pulse على GPT Nano، وVertex على DeepSeek R1 للتفكير. إذا تعذر WebSocket يرجع الطلب تلقائياً إلى قناة DarkPs HTTP ثم Ollama. لتعطيل قناة WebSocket أضف متغيراً نصياً `DARKPS_WS_ENABLED=false`.

## إعداد Cloudflare Pages

1. أنشئ قاعدة D1 باسم `arix-lnc`.
2. نفّذ ملف `migrations/0001_init.sql` على القاعدة من D1 Console أو Wrangler.
3. أنشئ Pages project من مستودع GitHub هذا.
4. اجعل مجلد النشر `public`، ولا تضع build command للمشروع الثابت.
5. أضف D1 binding باسم `DB` إلى المشروع من Settings → Bindings.
6. أضف Secrets باسم:

   - `ADMIN_PASSWORD`: كلمة مرور طويلة وفريدة للوحة الإدارة.
   - `SESSION_SECRET`: قيمة عشوائية لا تقل عن 32 حرفًا.

7. أعد النشر بعد إضافة الـ binding والـ secrets.
8. اربط الدومين من Cloudflare Pages، وبعدها يكون العنوان:

   `https://your-domain/v1`

اختياريًا، أضف متغيرًا نصيًا باسم `ARIX_SYSTEM_CONTEXT` من `Variables and Secrets` لتحديد سياق عام يضاف لكل محادثة، مثل شخصية المساعد أو قواعد الإجابة. لا تضع فيه أسرارًا.

## استخدام API

```bash
curl https://your-domain/v1/models \
  -H 'Authorization: Bearer arix_live_your_key'
```

```bash
curl https://your-domain/v1/chat/completions \
  -H 'Authorization: Bearer arix_live_your_key' \
  -H 'Content-Type: application/json' \
  -d '{
    "model": "arix-forge-v1",
    "messages": [{"role": "user", "content": "هلا"}]
  }'
```

### أدوات الوكلاء

أرسل تعريفات الأدوات بنفس صيغة OpenAI. DarkPs لا ينفذ الأداة بنفسه؛ يرجع طلب الاستدعاء فقط، ثم ينفذه برنامج الوكيل ويرسل رسالة `role: tool` في الطلب التالي. هذا يمنع الخادم من الوصول إلى جهازك أو تنفيذ أوامر غير مصرح بها.

```json
{
  "model": "arix-vertex-v1",
  "messages": [{"role":"user","content":"ما الطقس في بغداد؟"}],
  "tools": [{
    "type": "function",
    "function": {
      "name": "get_weather",
      "description": "Get current weather",
      "parameters": {"type":"object","properties":{"city":{"type":"string"}},"required":["city"]}
    }
  ]},
  "tool_choice": "auto"
}
```

إذا قرر النموذج استخدام الأداة، يكون الرد القياسي `finish_reason: "tool_calls"` وبداخله `message.tool_calls`. يمكن استخدام نفس عنوان `/v1` مع أطر الوكلاء التي تدعم OpenAI Chat Completions، أو `/v1/responses` مع عناصر `function_call` و`function_call_output`.

التفكير المتقدم متاح على `arix-vertex-v1` عبر `reasoning_effort` بقيم `low` أو `medium` أو `high` أو `max`. بقية النماذج تعمل بوضع الإكمال العادي. تستخدم البوابة `keep_alive` لمدة 15 دقيقة لتقليل وقت تحميل النموذج من الخادم الخارجي.

## تشغيل محلي

يتطلب Wrangler وD1 محلية. انسخ `.env.example` إلى `.dev.vars`، ثم استخدم:

```bash
npx wrangler pages dev public
```

لا تضع `.dev.vars` أو أي سر في GitHub.

## ملاحظة تشغيلية

التوجيه يعتمد على خادم Ollama خارجي محدد باسم مضيف عام في `functions/_shared/models.js`. استخدام اسم المضيف ضروري لأن Cloudflare Workers تمنع الطلبات إلى عناوين IP مباشرة. التوفر، الأداء، والخصوصية تابعون لمشغّل الخادم؛ لا ترسل كلمات مرور أو بيانات شخصية في الطلبات.

المزود السريع الأساسي هو `https://api.dark.ps/llm/vl`، مع رجوع تلقائي إلى Ollama إذا لم يرد. واجهة Chat تقبل صور `image_url` العامة وتحولها إلى `file_urls` للمزود. لتعطيل المزود السريع مؤقتًا أضف متغيرًا نصيًا باسم `DARKPS_ENABLED` وقيمته `false`.
