# アーキテクチャとファイル構成

## システム概要

`tofu-kataribe` は、外部クライアントから受け取った発話を LLM に送り、生成途中のテキスト、文単位のリアクション、必要に応じて音声情報を NDJSON で返すヘッドレス API サーバーです。

処理の大まかな流れは次のとおりです。

```text
外部クライアント
  -> Hono HTTP API
  -> 認証・入力検証・流量制御
  -> セッション単位の処理キュー
  -> 音声入力の場合は OpenAI 互換 LLM で文字化
  -> OpenAI 互換 LLM のストリーム
  -> リアクションタグ解析・文分割
  -> 音声合成（任意）・音声保存
  -> NDJSON イベントを順次返却
```

## ファイル構成

```text
tofu-kataribe/
├─ docs/
│  ├─ README.md                         # ドキュメントの入口
│  ├─ setup.md                          # ローカルセットアップ
│  ├─ integration.md                    # 外部サービスからの利用方法
│  ├─ architecture.md                   # 本ファイル
│  └─ deployment-vercel.md              # Vercel デプロイ設計・手順
├─ src/
│  ├─ index.ts                          # 依存関係の組み立てとローカル HTTP サーバー起動
│  ├─ provider-entry.ts                 # 音声プロバイダー指定コマンドの入口
│  ├─ config.ts                         # アプリ共通の環境変数読み込み
│  ├─ adapters/
│  │  ├─ http/app.ts                    # Hono のルート、認証、CORS、流量制御
│  │  ├─ llm/openai-compatible.ts       # OpenAI 互換 LLM のストリーミング接続
│  │  ├─ speech/providers.ts             # 音声合成プロバイダー
│  │  └─ storage/file-audio-storage.ts   # ローカルファイルへの一時音声保存
│  ├─ core/
│  │  ├─ ports.ts                       # 外部機能との境界となるインターフェース
│  │  ├─ store.ts                       # セッション単位の処理キュー
│  │  ├─ turn-service.ts                # 1ターン全体のユースケース
│  │  ├─ reaction-parser.ts             # LLM 出力中のリアクションタグ解析
│  │  └─ sentence-splitter.ts            # 生成テキストの文単位分割
│  └─ protocol/events.ts                 # NDJSON イベント型とリアクション一覧
├─ test/
│  ├─ core.test.ts                      # コア処理のテスト
│  ├─ http-app.test.ts                  # HTTP・ステートレス履歴・音声入力のテスト
│  └─ openai-compatible.test.ts         # LLM 認証・ストリーム処理のテスト
├─ .env.example                         # ローカル環境変数のひな型
├─ .prototools                          # proto 用 Node.js / pnpm バージョン
├─ package.json                         # 依存関係と開発コマンド
├─ pnpm-lock.yaml                       # pnpm の依存バージョン固定
├─ tsconfig.json                        # TypeScript 共通設定
└─ tsconfig.build.json                  # dist 出力用のビルド設定
```

`dist/`、`node_modules/`、`.data/`、`.env` は生成物またはローカルデータのため Git 管理しません。

## 主要コンポーネント

### HTTP 層

`src/adapters/http/app.ts` が Hono アプリを作成します。ここで次を担当します。

- CORS
- Bearer トークンによる API 認証
- Zod によるリクエスト検証
- IP 単位の簡易レート制限
- 同時ターン数の制限
- 同一セッションの直列化
- NDJSON ストリーミング

認証対象は `POST /v1/turns/stream` です。ヘルスチェックと返答音声の取得は現在認証されません。

### ターン処理

`src/core/turn-service.ts` が 1 回の発話処理を進行します。

1. `turn.started` を返す
2. 音声入力なら、現在ターンの音声を同じ LLM で文字化し、`input.transcribed` を返す
3. サーバーのシステムプロンプトと、フロントから受け取った過去・現在の音声を含む全メッセージを LLM に渡す
4. LLM の差分を `text.delta` として返す
5. リアクションタグを解析し、句読点または改行で文を分割する
6. 文ごとに `sentence.ready` を返す
7. 音声合成が有効なら返答音声を保存して `audio.ready` を返す
8. 会話内容を保存せず `turn.completed` を返す。失敗時は `turn.error` を返す

### 外部サービスとの境界

`src/core/ports.ts` のインターフェースを介して、LLM、音声合成、返答音声保存を交換できる設計です。

現在の実装は次の組み合わせです。

| 用途                   | 実装                                 | 現在の保存範囲           |
| ---------------------- | ------------------------------------ | ------------------------ |
| LLM・音声文字化        | OpenAI 互換 Chat Completions         | 外部サービス             |
| 会話履歴・記憶         | フロントが毎リクエストで送信         | kataribe では保存しない  |
| 音声合成               | none / ローカル VOICEVOX / TTS Quest | 外部サービスまたは無効   |
| 返答音声ファイル       | `FileAudioStorage`                   | ローカルの `.data/audio` |
| レート制限             | HTTP アダプター内の `Map`            | Node.js プロセス内のみ   |
| 同一セッションのキュー | `SessionQueue`                       | Node.js プロセス内のみ   |

## API

| メソッド | パス               | 認証            | 用途                                     |
| -------- | ------------------ | --------------- | ---------------------------------------- |
| `GET`    | `/v1/health`       | なし            | LLM、音声プロバイダー、稼働時間を返す    |
| `POST`   | `/v1/turns/stream` | 設定時は Bearer | 発話を処理し NDJSON をストリーミングする |
| `GET`    | `/v1/audio/:id`    | なし            | 一時保存された WAV 音声を取得する        |

`POST /v1/turns/stream` のリクエスト例です。

```json
{
  "sessionId": "discord:guild:channel",
  "messages": [{ "role": "user", "content": "こんにちは" }]
}
```

`sessionId` は英数字、`:`, `_`, `-` のみで 1〜128 文字です。`messages` は `user` / `assistant` の最大 32 件、テキスト合計 32,000 文字までで、最後を `user` にします。

音声入力では、ユーザーメッセージの `content` に `{ "type": "input_audio", "audioId": "turn-1" }` を置き、対応する WAV/MP3 を multipart の `audio.turn-1` フィールドへ入れます。音声履歴も同じ形式で全件送り、全音声ファイルの合計を 10 MiB 以下にします。kataribe は参照を OpenAI 互換の `input_audio` content part へ解決します。

## NDJSON イベント

1 行ごとに独立した JSON が返ります。主な順序は次のとおりですが、音声を無効にした場合は `audio.ready` を返しません。

```text
turn.started
  -> input.transcribed（音声入力時）
  -> text.delta（複数回）
  -> sentence.ready（文ごと）
  -> audio.ready（音声合成時、文ごと）
  -> turn.completed
```

処理途中で失敗した場合は `turn.error` を返します。HTTP ストリーム開始後のエラーは、HTTP ステータスではなくこのイベントで通知されます。

## 状態管理上の注意

会話履歴・記憶・入力音声・文字化結果は kataribe に保存しません。フロントが必要なテキストと元の音声ファイルを毎回送ります。`input.transcribed` は現在ターンの表示用情報であり、次回の LLM 履歴では元の音声を再送します。レート制限、同時実行数、セッションキューはプロセス内状態です。また、音声合成を有効にした場合の返答音声だけは一時的にローカル保存します。
