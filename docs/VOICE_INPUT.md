# Voice input

Dictate a message in the composer. Speech is recognized on this computer; the transcript goes into the draft and is never sent by itself.

Voice input is part of the desktop app from the Debian package. npm and `install.sh` do not include the speech engine, so dictation is unavailable in the `penguin-desktop` browser preview. See [Installation](INSTALL.md).

## Use

- Select the microphone or press `Ctrl+Shift+D` to start, and again to insert the text at the caret. Hold either one to talk and let go to finish.
- `Esc` or **Discard** throws the recording away. Edits made in the draft meanwhile stay.
- A recording can be up to 5 minutes long. Leaving the chat ends it; the text then waits in the draft of that chat.
- The first use asks before it downloads a speech model. After that, dictation works offline.

**Settings → Voice** lists the models with their size, licence and state, and has the language, processor, memory, filler sound, silence, dictionary and test controls.

## Models

| Model | Download | Languages | Licence |
| --- | --- | --- | --- |
| Parakeet Ultra Q8_0 (default) | 740 MB | 25 European | CC-BY-4.0. By Moondream, based on NVIDIA parakeet-tdt-0.6b-v3 |
| Whisper Small Q8_0 | 270 MB | Includes languages outside Europe | Apache-2.0 |
| Whisper Base Q8_0 | 85 MB | Includes languages outside Europe | Apache-2.0 |

Silero VAD 6.2 (1.2 MB, MIT) finds the spoken parts and is downloaded with the first model. Every file is pinned in `src/dictation/models.ts` to a Hugging Face revision, size and SHA-256. A download that is interrupted continues later; a file that fails the check is deleted.

Files are stored in `PENGUIN_HOME/speech` (default `~/.penguin/speech`), readable only by the owner: `models/` and `settings.json`.

Recognition uses [transcribe.cpp](https://github.com/handy-computer/transcribe.cpp) with Vulkan when a graphics card works, and the processor otherwise. The first recording after the model was loaded can take a few seconds longer.

## Privacy

- The recording stays in memory: from the window over the token-protected loopback server to the speech process. It is not written to disk, logged, attached to a session or sent to a provider. There is no option to keep it.
- The speech process receives no API keys and opens no connection. The only network traffic is the model download.
- **Correct the text with the chat's model** is off by default. When it is on, the transcript (text only) goes to the provider selected in the chat. If that fails, the spoken text is inserted.
- The window may use the microphone, and nothing else: the camera and all other pages, including the workbench browser, are refused.

## Parts

| File | Task |
| --- | --- |
| `src/dictation/download.ts` | Resumable, verified download |
| `src/dictation/service.ts` | Settings, status, the speech process, idle unload, fallback to the processor |
| `src/dictation/worker.ts` | Speech process: finds speech, splits it at pauses, transcribes |
| `src/dictation/text.ts` | Filler sounds and dictionary |
| `src/desktop/dictation-api.ts` | Routes |
| `src/desktop/dictation-capture.ts`, `dictation-recorder.ts` | Microphone to 16 kHz mono PCM |
| `src/desktop/dictation-ui.ts` | Composer and settings |

## Routes

All need the desktop token. Those without a listed response return the status.

| Route | Body | Result |
| --- | --- | --- |
| `GET /api/dictation` | | `{ supported, state: "missing" \| "downloading" \| "ready", download, downloadError, engine, transcribing, models, settings, directory }` |
| `PATCH /api/dictation/settings` | Any of the settings; `projectDictionary: { id, text }` for one project | |
| `POST /api/dictation/download` | `{ model }` | Starts in the background; poll the status |
| `POST /api/dictation/cancel-download` | | Keeps the partial file |
| `POST /api/dictation/delete` | `{ model }` | |
| `POST /api/dictation/prepare`, `/unload` | | Load or free the model |
| `POST /api/dictation/transcribe?projectId=` | `application/octet-stream`: s16le, 16 kHz, mono | `{ text, language, audioMs, durationMs, device }`. `text` is empty when nobody spoke. Closing the request cancels |
| `POST /api/dictation/cleanup` | `{ text, provider, model, projectId? }` | `{ text }` |

Error codes: `unsupported`, `model_missing`, `busy`, `invalid_audio`, `too_long`, `model_failed`, `transcription_failed`, `cancelled`, `invalid_settings`, `cleanup_failed`, and in `downloadError` also `download_failed`, `checksum_mismatch`, `no_space`.
