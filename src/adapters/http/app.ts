import { Hono, type Context } from "hono";
import { cors } from "hono/cors";
import { stream } from "hono/streaming";
import { z } from "zod";
import { ndjson } from "../../protocol/events.js";
import type {
  AudioInput,
  AudioStorage,
  ChatMessage,
  LlmProvider,
  SpeechProvider,
} from "../../core/ports.js";
import { SessionQueue } from "../../core/store.js";
import { TurnService } from "../../core/turn-service.js";
const sessionIdSchema = z.string().regex(/^[A-Za-z0-9:_-]{1,128}$/);
const textContentSchema = z
  .string()
  .min(1)
  .max(4000)
  .refine((value) => value.trim().length > 0);
const textMessageSchema = z.object({
  role: z.enum(["user", "assistant"]),
  content: textContentSchema,
});
const textMessagesSchema = z
  .array(textMessageSchema)
  .max(32)
  .refine(
    (messages) => messages.reduce((total, message) => total + message.content.length, 0) <= 32_000,
  );
const textRequestSchema = z.object({
  sessionId: sessionIdSchema,
  messages: textMessagesSchema.min(1).refine((messages) => messages.at(-1)?.role === "user"),
});
const audioReferenceSchema = z.object({
  type: z.literal("input_audio"),
  audioId: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
});
const textPartSchema = z.object({ type: z.literal("text"), text: textContentSchema });
const userMultipartMessageSchema = z.object({
  role: z.literal("user"),
  content: z.union([
    textContentSchema,
    z
      .array(z.discriminatedUnion("type", [textPartSchema, audioReferenceSchema]))
      .min(1)
      .max(4)
      .refine((parts) => parts.filter((part) => part.type === "input_audio").length <= 1),
  ]),
});
const multipartMessageSchema = z.discriminatedUnion("role", [
  userMultipartMessageSchema,
  z.object({ role: z.literal("assistant"), content: textContentSchema }),
]);
const multipartMessagesSchema = z
  .array(multipartMessageSchema)
  .min(1)
  .max(32)
  .refine(
    (messages) =>
      messages.reduce(
        (total, message) =>
          total +
          (typeof message.content === "string"
            ? message.content.length
            : message.content.reduce(
                (partTotal, part) => partTotal + (part.type === "text" ? part.text.length : 0),
                0,
              )),
        0,
      ) <= 32_000,
  )
  .refine((messages) => {
    const current = messages.at(-1);
    return (
      current?.role === "user" &&
      Array.isArray(current.content) &&
      current.content.some((part) => part.type === "input_audio")
    );
  })
  .refine((messages) => {
    const ids = messages.flatMap((message) =>
      typeof message.content === "string"
        ? []
        : message.content.flatMap((part) => (part.type === "input_audio" ? [part.audioId] : [])),
    );
    return new Set(ids).size === ids.length;
  });
type MultipartMessage = z.infer<typeof multipartMessageSchema>;
const MAX_AUDIO_BYTES = 10 * 1024 * 1024;
const audioFormats = new Map<string, AudioInput["format"]>([
  ["audio/wav", "wav"],
  ["audio/x-wav", "wav"],
  ["audio/mpeg", "mp3"],
]);

function referencedAudioIds(messages: MultipartMessage[]): string[] {
  return messages.flatMap((message) =>
    typeof message.content === "string"
      ? []
      : message.content.flatMap((part) => (part.type === "input_audio" ? [part.audioId] : [])),
  );
}
export function createApp(deps: {
  llm: LlmProvider;
  speech: SpeechProvider;
  audio: AudioStorage;
  systemPrompt: string;
  authToken: string | undefined;
  corsOrigins?: string[];
  rateLimitMax: number;
  rateLimitWindowMs: number;
  maxConcurrentTurns: number;
}) {
  const app = new Hono();
  const queue = new SessionQueue();
  const ips = new Map<string, number[]>();
  let active = 0;
  const started = Date.now();
  app.use(
    "*",
    cors({
      origin: (origin) => (!origin || (deps.corsOrigins ?? []).includes(origin) ? origin : null),
    }),
  );
  const authorize = (c: Context) =>
    !deps.authToken || c.req.header("authorization") === `Bearer ${deps.authToken}`;
  app.get("/v1/health", async (c) => {
    const ok = (await deps.llm.health()) && (await deps.speech.health());
    return c.json(
      {
        llm: ok,
        speechProvider: deps.speech.name,
        uptimeSeconds: Math.floor((Date.now() - started) / 1000),
      },
      ok ? 200 : 503,
    );
  });
  app.get("/v1/audio/:id", async (c) => {
    const item = await deps.audio.get(c.req.param("id"));
    if (!item)
      return c.json({ error: { code: "AUDIO_NOT_FOUND", message: "Audio not found" } }, 404);
    return new Response(Buffer.from(item.bytes), { headers: { "content-type": item.contentType } });
  });
  app.post("/v1/turns/stream", async (c) => {
    if (!authorize(c))
      return c.json({ error: { code: "UNAUTHORIZED", message: "Unauthorized" } }, 401);
    let sessionId: string;
    let messages: ChatMessage[];
    let audioInput: AudioInput | undefined;
    const contentType = c.req.header("content-type") ?? "";
    if (contentType.startsWith("application/json")) {
      const parsed = textRequestSchema.safeParse(await c.req.json().catch(() => undefined));
      if (!parsed.success)
        return c.json({ error: { code: "INVALID_REQUEST", message: "Invalid request" } }, 400);
      sessionId = parsed.data.sessionId;
      messages = parsed.data.messages;
    } else if (contentType.startsWith("multipart/form-data")) {
      const body = await c.req.parseBody().catch(() => undefined);
      if (!body)
        return c.json({ error: { code: "INVALID_REQUEST", message: "Invalid request" } }, 400);
      const parsedSessionId = sessionIdSchema.safeParse(body.sessionId);
      let parsedMessages: unknown;
      try {
        parsedMessages = JSON.parse(typeof body.messages === "string" ? body.messages : "[]");
      } catch {
        parsedMessages = undefined;
      }
      const messagesResult = multipartMessagesSchema.safeParse(parsedMessages);
      if (!parsedSessionId.success || !messagesResult.success)
        return c.json({ error: { code: "INVALID_REQUEST", message: "Invalid request" } }, 400);
      const audioIds = referencedAudioIds(messagesResult.data);
      const submittedAudioIds = Object.keys(body)
        .filter((key) => key.startsWith("audio."))
        .map((key) => key.slice("audio.".length));
      if (
        submittedAudioIds.length !== audioIds.length ||
        submittedAudioIds.some((id) => !audioIds.includes(id))
      )
        return c.json({ error: { code: "INVALID_REQUEST", message: "Invalid request" } }, 400);
      const audioInputs = new Map<string, AudioInput>();
      let totalAudioBytes = 0;
      for (const audioId of audioIds) {
        const audio = body[`audio.${audioId}`];
        if (!(audio instanceof File) || audio.size === 0)
          return c.json({ error: { code: "INVALID_REQUEST", message: "Invalid request" } }, 400);
        totalAudioBytes += audio.size;
        if (totalAudioBytes > MAX_AUDIO_BYTES)
          return c.json(
            { error: { code: "AUDIO_TOO_LARGE", message: "Audio history exceeds 10 MiB" } },
            413,
          );
        const format = audioFormats.get(audio.type.toLowerCase());
        if (!format)
          return c.json(
            { error: { code: "UNSUPPORTED_AUDIO_TYPE", message: "Audio must be WAV or MP3" } },
            415,
          );
        audioInputs.set(audioId, {
          bytes: new Uint8Array(await audio.arrayBuffer()),
          format,
        });
      }
      sessionId = parsedSessionId.data;
      messages = messagesResult.data.map((message) => ({
        role: message.role,
        content:
          typeof message.content === "string"
            ? message.content
            : message.content.map((part) => {
                if (part.type === "text") return part;
                const audio = audioInputs.get(part.audioId);
                if (!audio) throw new Error("INVALID_REQUEST");
                return {
                  type: "input_audio" as const,
                  input_audio: {
                    data: Buffer.from(audio.bytes).toString("base64"),
                    format: audio.format,
                  },
                };
              }),
      }));
      const current = messagesResult.data.at(-1);
      const currentAudioId =
        current && Array.isArray(current.content)
          ? current.content.find((part) => part.type === "input_audio")?.audioId
          : undefined;
      audioInput = currentAudioId ? audioInputs.get(currentAudioId) : undefined;
      if (!audioInput)
        return c.json({ error: { code: "INVALID_REQUEST", message: "Invalid request" } }, 400);
    } else {
      return c.json({ error: { code: "INVALID_REQUEST", message: "Invalid request" } }, 400);
    }
    const ip = c.req.header("x-forwarded-for")?.split(",")[0]?.trim() || "local";
    if (deps.rateLimitMax > 0) {
      const now = Date.now();
      const hits = (ips.get(ip) ?? []).filter((t) => now - t < deps.rateLimitWindowMs);
      if (hits.length >= deps.rateLimitMax)
        return c.json({ error: { code: "RATE_LIMITED", message: "Too many requests" } }, 429, {
          "Retry-After": String(Math.ceil(deps.rateLimitWindowMs / 1000)),
        });
      hits.push(now);
      ips.set(ip, hits);
    }
    if (deps.maxConcurrentTurns > 0 && active >= deps.maxConcurrentTurns)
      return c.json({ error: { code: "TOO_MANY_TURNS", message: "Too many turns" } }, 429, {
        "Retry-After": "1",
      });
    active += 1;
    const service = new TurnService(deps);
    return stream(c, async (s) => {
      try {
        await queue.enqueue(sessionId, async () => {
          for await (const event of service.run(sessionId, messages, audioInput, c.req.raw.signal))
            await s.write(ndjson(event));
        });
      } finally {
        active -= 1;
      }
    });
  });
  return app;
}
