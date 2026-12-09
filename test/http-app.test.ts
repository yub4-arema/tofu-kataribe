import { describe, expect, it, vi } from "vitest";
import { createApp } from "../src/adapters/http/app.js";
import type { AudioStorage, ChatMessage, LlmProvider, SpeechProvider } from "../src/core/ports.js";

function createTestApp(options?: {
  transcript?: string;
  speech?: SpeechProvider;
  audio?: AudioStorage;
}) {
  const streamedMessages: ChatMessage[][] = [];
  const transcribe = vi.fn<LlmProvider["transcribe"]>(
    async () => options?.transcript ?? "音声の内容",
  );
  const llm: LlmProvider = {
    async *stream(messages) {
      streamedMessages.push(messages);
      yield "[reaction:happy]返答。";
    },
    transcribe,
    async health() {
      return true;
    },
  };
  const speech: SpeechProvider =
    options?.speech ??
    ({
      name: "none",
      async synthesize() {
        return undefined;
      },
      async health() {
        return true;
      },
    } satisfies SpeechProvider);
  const audio: AudioStorage =
    options?.audio ??
    ({
      async save() {
        throw new Error("unexpected audio save");
      },
      async get() {
        return undefined;
      },
      async sweep() {},
    } satisfies AudioStorage);
  const app = createApp({
    llm,
    speech,
    audio,
    systemPrompt: "system",
    authToken: undefined,
    rateLimitMax: 0,
    rateLimitWindowMs: 60_000,
    maxConcurrentTurns: 0,
  });
  return { app, streamedMessages, transcribe };
}

async function readEvents(response: Response) {
  return (await response.text())
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { type: string });
}

describe("POST /v1/turns/stream", () => {
  it("uses only the messages supplied by the client on each text turn", async () => {
    const { app, streamedMessages } = createTestApp();
    const first = await app.request("/v1/turns/stream", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        sessionId: "same-session",
        messages: [
          { role: "user", content: "過去の質問" },
          { role: "assistant", content: "過去の返答" },
          { role: "user", content: "今回の質問" },
        ],
      }),
    });
    expect(first.status).toBe(200);
    await first.text();

    const second = await app.request("/v1/turns/stream", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        sessionId: "same-session",
        messages: [{ role: "user", content: "新しい質問だけ" }],
      }),
    });
    expect(second.status).toBe(200);
    await second.text();

    expect(streamedMessages[0]?.slice(2)).toEqual([
      { role: "user", content: "過去の質問" },
      { role: "assistant", content: "過去の返答" },
      { role: "user", content: "今回の質問" },
    ]);
    expect(streamedMessages[1]?.slice(2)).toEqual([{ role: "user", content: "新しい質問だけ" }]);
  });

  it.each([
    { mimeType: "audio/wav", fileName: "voice.wav", format: "wav" as const },
    { mimeType: "audio/mpeg", fileName: "voice.mp3", format: "mp3" as const },
  ])("transcribes $format multipart audio before streaming the response", async (audioCase) => {
    const { app, streamedMessages, transcribe } = createTestApp({ transcript: "こんにちは" });
    const form = new FormData();
    form.set("sessionId", "audio-session");
    form.set(
      "messages",
      JSON.stringify([
        { role: "assistant", content: "どうぞ" },
        {
          role: "user",
          content: [{ type: "input_audio", audioId: "current" }],
        },
      ]),
    );
    form.set(
      "audio.current",
      new File([new Uint8Array([1, 2, 3])], audioCase.fileName, { type: audioCase.mimeType }),
    );

    const response = await app.request("/v1/turns/stream", { method: "POST", body: form });
    expect(response.status).toBe(200);
    const events = await readEvents(response);

    expect(transcribe).toHaveBeenCalledWith(
      { bytes: new Uint8Array([1, 2, 3]), format: audioCase.format },
      expect.any(AbortSignal),
    );
    expect(events.map((event) => event.type)).toEqual([
      "turn.started",
      "input.transcribed",
      "text.delta",
      "sentence.ready",
      "turn.completed",
    ]);
    expect(streamedMessages[0]?.slice(2)).toEqual([
      { role: "assistant", content: "どうぞ" },
      {
        role: "user",
        content: [
          {
            type: "input_audio",
            input_audio: { data: "AQID", format: audioCase.format },
          },
        ],
      },
    ]);
  });

  it("passes previous and current recordings to the LLM as audio history", async () => {
    const { app, streamedMessages, transcribe } = createTestApp({ transcript: "今回の音声" });
    const form = new FormData();
    form.set("sessionId", "audio-history");
    form.set(
      "messages",
      JSON.stringify([
        {
          role: "user",
          content: [{ type: "input_audio", audioId: "previous" }],
        },
        { role: "assistant", content: "前回の返答" },
        {
          role: "user",
          content: [
            { type: "text", text: "この音声に答えて" },
            { type: "input_audio", audioId: "current" },
          ],
        },
      ]),
    );
    form.set(
      "audio.previous",
      new File([new Uint8Array([1])], "previous.wav", { type: "audio/wav" }),
    );
    form.set(
      "audio.current",
      new File([new Uint8Array([2])], "current.mp3", { type: "audio/mpeg" }),
    );

    const response = await app.request("/v1/turns/stream", { method: "POST", body: form });
    expect(response.status).toBe(200);
    await response.text();

    expect(transcribe).toHaveBeenCalledOnce();
    expect(transcribe).toHaveBeenCalledWith(
      { bytes: new Uint8Array([2]), format: "mp3" },
      expect.any(AbortSignal),
    );
    expect(streamedMessages[0]?.slice(2)).toEqual([
      {
        role: "user",
        content: [{ type: "input_audio", input_audio: { data: "AQ==", format: "wav" } }],
      },
      { role: "assistant", content: "前回の返答" },
      {
        role: "user",
        content: [
          { type: "text", text: "この音声に答えて" },
          { type: "input_audio", input_audio: { data: "Ag==", format: "mp3" } },
        ],
      },
    ]);
  });

  it("does not expose the removed session history endpoint", async () => {
    const { app } = createTestApp();
    const response = await app.request("/v1/sessions/old-session", { method: "DELETE" });
    expect(response.status).toBe(404);
  });

  it("rejects invalid messages and unsupported audio", async () => {
    const { app } = createTestApp();
    const invalidText = await app.request("/v1/turns/stream", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        sessionId: "invalid",
        messages: [{ role: "assistant", content: "last role is invalid" }],
      }),
    });
    expect(invalidText.status).toBe(400);

    const form = new FormData();
    form.set("sessionId", "invalid-audio");
    form.set(
      "messages",
      JSON.stringify([{ role: "user", content: [{ type: "input_audio", audioId: "current" }] }]),
    );
    form.set("audio.current", new File(["audio"], "voice.ogg", { type: "audio/ogg" }));
    const invalidAudio = await app.request("/v1/turns/stream", { method: "POST", body: form });
    expect(invalidAudio.status).toBe(415);
    await expect(invalidAudio.json()).resolves.toEqual({
      error: { code: "UNSUPPORTED_AUDIO_TYPE", message: "Audio must be WAV or MP3" },
    });
  });

  it("rejects audio larger than 10 MiB", async () => {
    const { app } = createTestApp();
    const form = new FormData();
    form.set("sessionId", "large-audio");
    form.set(
      "messages",
      JSON.stringify([
        { role: "user", content: [{ type: "input_audio", audioId: "previous" }] },
        { role: "assistant", content: "previous response" },
        { role: "user", content: [{ type: "input_audio", audioId: "current" }] },
      ]),
    );
    form.set(
      "audio.previous",
      new File([new Uint8Array(5 * 1024 * 1024)], "previous.wav", { type: "audio/wav" }),
    );
    form.set(
      "audio.current",
      new File([new Uint8Array(5 * 1024 * 1024 + 1)], "current.wav", { type: "audio/wav" }),
    );
    const response = await app.request("/v1/turns/stream", { method: "POST", body: form });
    expect(response.status).toBe(413);
    await expect(response.json()).resolves.toEqual({
      error: { code: "AUDIO_TOO_LARGE", message: "Audio history exceeds 10 MiB" },
    });
  });

  it("keeps the existing synthesized audio events", async () => {
    const speech: SpeechProvider = {
      name: "test",
      async synthesize() {
        return { bytes: new Uint8Array([9]), contentType: "audio/wav" };
      },
      async health() {
        return true;
      },
    };
    const audio: AudioStorage = {
      async save() {
        return { id: "audio-id", url: "/v1/audio/audio-id", expiresAt: new Date(0) };
      },
      async get() {
        return undefined;
      },
      async sweep() {},
    };
    const { app } = createTestApp({ speech, audio });
    const response = await app.request("/v1/turns/stream", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        sessionId: "speech-output",
        messages: [{ role: "user", content: "話して" }],
      }),
    });
    expect(response.status).toBe(200);
    const events = await readEvents(response);
    expect(events.map((event) => event.type)).toContain("audio.ready");
  });
});
