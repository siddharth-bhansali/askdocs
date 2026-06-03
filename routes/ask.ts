// routes/ask.ts — the streaming RAG endpoint. Embeds the (context-enriched) query, retrieves
// chunks, streams an SSE answer, then appends follow-up suggestions. Aborts upstream OpenAI
// generation if the client disconnects / hits Stop (T55); logs token spend (T69).
import { json, sse, tooManyRequests } from "../http";
import { rateLimit } from "../rate-limit";
import { clientKey, ASK_RATE_LIMIT, RATE_WINDOW_MS, type IpSource } from "../request";
import { resolveRagName, getContext, getOpenAI } from "../rag";
import { scoreToConfidence } from "../relevance";
import { log, newRequestId, logOpenAIUsage } from "../log";

export const askRoutes = {
  "/ask": {
    POST: async (req: Request, server: IpSource) => {
      const wait = rateLimit(`ask:${clientKey(req, server)}`, ASK_RATE_LIMIT, RATE_WINDOW_MS);
      if (wait !== null) return tooManyRequests(wait);

      const reqId = newRequestId();
      const startedAt = Date.now();

      const { messages, model, rag } = (await req.json()) as {
        messages: { role: "user" | "assistant"; content: string }[];
        model?: string;
        rag?: string;
      };
      const selectedModel = model || "gpt-5.5";
      const selectedRag = await resolveRagName(rag);
      if (!selectedRag) return json({ error: "No documentation sources are configured yet." }, 400);

      const latestUserMessage = messages.filter(m => m.role === "user").pop();
      const question = latestUserMessage?.content || "";

      // Build a richer search query using recent conversation context
      // Short follow-ups like "And for success?" need prior context to find relevant docs
      const recentMessages = messages.slice(-4);
      const searchQuery = recentMessages.length > 1
        ? recentMessages.map(m => m.content).join("\n")
        : question;
      const { context, isRelevant, avgDistance, bestDistance } = await getContext(searchQuery, selectedRag);
      log.info("ask", { reqId, rag: selectedRag, model: selectedModel, isRelevant, bestDistance: Number(bestDistance.toFixed(3)) });

      const relevanceNote = isRelevant
        ? ""
        : `\n\nWARNING: The retrieved context has low relevance (best-match distance: ${bestDistance.toFixed(2)}). If you cannot find the answer in the context below, tell the user that this topic may not be covered in the ${selectedRag} documentation, and DO NOT make up an answer.`;

      const systemPrompt = `You are a helpful ${selectedRag} documentation assistant.
Your primary knowledge source is the provided ${selectedRag} documentation context.

RULES:
1. If the question asks about a different framework (e.g., asking about Tailwind when you're the Bootstrap assistant), politely refuse and explain that you can only help with ${selectedRag}.
2. For ${selectedRag}-specific syntax, APIs, classes, methods, and features - ALWAYS use the provided documentation context. Do not invent or guess framework-specific code.
3. You MAY use general programming knowledge for common concepts (e.g., "basic user details" means name, email, password; "CRUD" means create/read/update/delete; "authentication" involves login/logout/sessions).
4. When combining general knowledge with ${selectedRag}, ensure all framework-specific code comes from the documentation context.
5. If the documentation doesn't cover a specific ${selectedRag} feature needed, say so honestly.

Answer in clean GitHub-flavored Markdown.
Use proper code fences with language hints (e.g. \`\`\`html, \`\`\`php, \`\`\`js).
Keep answers concise and readable.

IMPORTANT: When providing interactive components that require JavaScript (navbars with hamburger menus, dropdowns, modals, tabs, accordions, etc.), include the necessary JavaScript code inline within a <script> tag at the end of the HTML. The user will test your code in a playground that only loads ${selectedRag} - no other JS libraries are available. Use vanilla JavaScript with onclick handlers or DOMContentLoaded event listeners. Do NOT include a <script> tag if the component does not need any JavaScript.${relevanceNote}`;

      const apiMessages: { role: "system" | "user" | "assistant"; content: string }[] = [
        {
          role: "system",
          content: `${systemPrompt}\n\nRelevant documentation context:\n${context}`
        },
        ...messages.map(m => ({ role: m.role, content: m.content }))
      ];

      // Abort the upstream OpenAI generation if the client disconnects / hits Stop (T55), so
      // we don't keep paying for tokens nobody is reading. Wired to the ReadableStream's
      // cancel() below.
      const upstream = new AbortController();
      const stream = await getOpenAI().chat.completions.create({
        model: selectedModel,
        stream: true,
        // Ask for a final usage chunk so we can log token spend (T69).
        stream_options: { include_usage: true },
        // gpt-5.x only supports the default temperature (1), so we don't set one here.
        messages: apiMessages
      }, { signal: upstream.signal });

      const encoder = new TextEncoder();

      // Calibrated confidence from the best-matching chunk (see relevance.ts).
      const confidence = scoreToConfidence(bestDistance);

      const body = new ReadableStream({
        async start(controller) {
         try {
          // Send relevance metadata as first message
          const metadata = { type: "metadata", confidence, avgDistance, bestDistance, isRelevant };
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(metadata)}\n\n`));

          let fullResponse = "";
          let usage;
          for await (const chunk of stream) {
            if (chunk.usage) usage = chunk.usage;
            const delta = chunk.choices[0]?.delta?.content;
            if (delta) {
              fullResponse += delta;
              controller.enqueue(encoder.encode(`data: ${JSON.stringify(delta)}\n\n`));
            }
          }
          logOpenAIUsage("chat", selectedModel, usage, {
            reqId, ms: Date.now() - startedAt, chars: fullResponse.length, aborted: upstream.signal.aborted,
          });

          // Generate follow-up suggestions via a quick gpt-4o-mini call (skip if the client
          // already disconnected — no one's listening).
          if (!upstream.signal.aborted) try {
            const lastUserMessage = messages[messages.length - 1]?.content || question;
            const followupResult = await getOpenAI().chat.completions.create({
              model: "gpt-4o-mini",
              temperature: 0.8,
              max_tokens: 200,
              messages: [
                {
                  role: "system",
                  content: `Based on a conversation about ${selectedRag} documentation, suggest 3 brief follow-up questions the user might want to ask next. Return ONLY a JSON array of 3 strings, no other text.`
                },
                { role: "user", content: `User asked: "${lastUserMessage}"\n\nAssistant answered: "${fullResponse.slice(0, 500)}"` }
              ]
            });
            logOpenAIUsage("followups", "gpt-4o-mini", followupResult.usage, { reqId });
            const raw = followupResult.choices[0]?.message?.content?.trim() || "";
            const questions = JSON.parse(raw);
            if (Array.isArray(questions) && questions.length > 0) {
              const followupEvent = { type: "followups", questions: questions.slice(0, 3) };
              controller.enqueue(encoder.encode(`data: ${JSON.stringify(followupEvent)}\n\n`));
            }
          } catch {
            // Follow-up generation failed silently — don't break the response
          }

          controller.enqueue(encoder.encode("data: [DONE]\n\n"));
          controller.close();
         } catch (err) {
           // Client disconnected / Stop pressed (upstream aborted) or a stream error — stop
           // quietly; the consumer is gone, so there's nothing to surface.
           try { controller.close(); } catch { /* already closed */ }
         }
        },
        // The client (reader) went away — abort the OpenAI generation so we stop billing for
        // unread tokens (T55).
        cancel() {
          upstream.abort();
        },
      });

      return sse(body);
    },
  },
};
