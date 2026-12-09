# tofu-kataribe

Headless AItuber server built with Node.js 24, TypeScript, and Hono. It exposes NDJSON APIs only; web, Discord, and YouTube clients are intentionally external.

## Documentation

- [Documentation index](./docs/README.md)
- [Local setup](./docs/setup.md)
- [Connecting another service to kataribe](./docs/integration.md)
- [Architecture and file layout](./docs/architecture.md)
- [Vercel deployment](./docs/deployment-vercel.md)

## Setup

```sh
proto install
pnpm install
cp .env.example .env
pnpm dev
```

On PowerShell, use `Copy-Item .env.example .env` instead of `cp`. Configure the LLM endpoint and authentication in `.env` before starting. See [docs/setup.md](./docs/setup.md) for provider-specific examples and verification steps.

## API

- `POST /v1/turns/stream` accepts the client-managed conversation as JSON, or the current and previous WAV/MP3 recordings as multipart form data, and streams NDJSON turn events.
- `GET /v1/audio/:id` returns temporary WAV audio.
- `GET /v1/health` returns LLM, selected speech provider, and uptime without secrets.

## Connecting another service

Other services use kataribe as a stateless HTTP streaming API. The client sends all conversation messages needed for the current turn; kataribe does not retain them between requests.

```sh
curl -N -X POST http://localhost:3001/v1/turns/stream \
  -H 'content-type: application/json' \
  -H 'authorization: Bearer YOUR_API_AUTH_TOKEN' \
  -d '{"sessionId":"discord:guild:channel","messages":[{"role":"user","content":"こんにちは"}]}'
```

The authorization header is only required when `API_AUTH_TOKEN` is configured. Keep this token on the server side; do not embed it in browser JavaScript. Robust Node.js streaming code, browser proxy guidance, Bot/Webhook patterns, event handling, audio URL handling, and error behavior are documented in [docs/integration.md](./docs/integration.md).

## Speech providers

```sh
pnpm dev:none
pnpm dev:local
pnpm dev:api
```

TTS Quest V3 is an unofficial VOICEVOX service. Check all character and voice library terms before use. Local VOICEVOX installation, launch, and monitoring are managed separately by the operator.

The matching production commands are `pnpm start:none`, `pnpm start:local`, and `pnpm start:api` after `pnpm build`. Provider URLs, speaker IDs, API keys, and other settings come from `.env`. Plain `pnpm dev` and `pnpm start` use the `SPEECH_PROVIDER` value from `.env`.

## LLM providers

The LLM adapter uses the OpenAI-compatible Chat Completions format. Set a full `/v1/chat/completions` URL and model name to switch providers. WAV/MP3 input additionally requires a model that supports the `input_audio` content part.

For an Ollama server behind Basic authentication:

```sh
OPENAI_BASE_URL=http://your-ollama-host:5806/v1/chat/completions \
OPENAI_MODEL=llama4:scout \
OPENAI_BASIC_USERNAME=your-username \
OPENAI_BASIC_PASSWORD=your-password \
pnpm dev
```

For a provider using Bearer authentication, set `OPENAI_API_KEY` instead and leave `OPENAI_BASIC_USERNAME` and `OPENAI_BASIC_PASSWORD` empty. Do not commit real credentials; use [.env.example](./.env.example) as the configuration template.

## NDJSON examples

```sh
curl -N -X POST http://localhost:3001/v1/turns/stream \
  -H 'content-type: application/json' \
  -d '{"sessionId":"local:demo","messages":[{"role":"user","content":"こんにちは"}]}'
```

Do not parse each network chunk as one JSON value: one JSON line may be split across chunks. Use the buffered parser in [docs/integration.md](./docs/integration.md).

## Operations

On a Mac mini, keep only this Node process under `launchd`; manage VOICEVOX separately. Conversation history and memory belong to the client and are never persisted by kataribe.

## Checks

```sh
pnpm check
```
