/**
 * Speech models that voice input can download. Every file is pinned to one
 * revision, size and SHA-256, so a changed or damaged file is never loaded.
 */
export interface SpeechFile {
  file: string;
  url: string;
  size: number;
  sha256: string;
}

export interface SpeechModel extends SpeechFile {
  id: string;
  name: string;
  summary: string;
  /** ISO 639-1 codes the user can choose. An empty list means automatic detection only. */
  languages: readonly string[];
  licence: { name: string; url: string };
  /** The page that names the authors; CC-BY-4.0 requires the credit. */
  source: string;
  credit: string;
}

const hub = (repo: string, revision: string, file: string) =>
  `https://huggingface.co/${repo}/resolve/${revision}/${file}`;

const APACHE = { name: "Apache-2.0", url: "https://www.apache.org/licenses/LICENSE-2.0" };
const WHISPER_LANGUAGES = ["en", "de", "fr", "es", "it", "pt", "nl", "pl", "ru", "uk", "cs", "da", "sv", "fi", "hu", "ro", "el",
  "tr", "ar", "hi", "ja", "ko", "zh"] as const;

export const SPEECH_MODELS: readonly SpeechModel[] = Object.freeze([
  {
    id: "parakeet-ultra",
    name: "Parakeet Ultra",
    summary: "Best accuracy. 25 European languages, detected automatically.",
    file: "parakeet-ultra-Q8_0.gguf",
    url: hub("handy-computer/parakeet-ultra-gguf", "a1539be1b849ea7463b88343e5277b373d0c4ea9", "parakeet-ultra-Q8_0.gguf"),
    size: 740_363_168,
    sha256: "007a59761e9258779f189df396b50d12b83bb5b79e66df4b955c230d2f2a0a59",
    languages: ["en", "de", "fr", "es", "it", "pt", "ru", "uk", "hr", "sl", "lv", "lt", "et", "fi", "sv", "da", "nl", "pl", "cs",
      "sk", "hu", "ro", "bg", "el", "mt"],
    licence: { name: "CC-BY-4.0", url: "https://creativecommons.org/licenses/by/4.0/" },
    source: "https://huggingface.co/handy-computer/parakeet-ultra-gguf",
    credit: "Parakeet Ultra by Moondream, based on NVIDIA parakeet-tdt-0.6b-v3. GGUF conversion by Handy.",
  },
  {
    id: "whisper-small",
    name: "Whisper Small",
    summary: "Medium size. More languages outside Europe.",
    file: "whisper-small-Q8_0.gguf",
    url: hub("handy-computer/whisper-small-gguf", "4afdc7942ecf1997f359deae48a63506b062eac4", "whisper-small-Q8_0.gguf"),
    size: 269_751_136,
    sha256: "9b9c8811bbcc82a7766f0fb0925614bdacb0923b2cc630daeac17108b655b860",
    languages: WHISPER_LANGUAGES,
    licence: APACHE,
    source: "https://huggingface.co/handy-computer/whisper-small-gguf",
    credit: "Whisper by OpenAI. GGUF conversion by Handy.",
  },
  {
    id: "whisper-base",
    name: "Whisper Base",
    summary: "Smallest download for older computers. Makes more mistakes.",
    file: "whisper-base-Q8_0.gguf",
    url: hub("handy-computer/whisper-base-gguf", "42fcd2077de47c36d779309e0e91b76ec620f56d", "whisper-base-Q8_0.gguf"),
    size: 84_962_880,
    sha256: "81c069428bc8a24551a8169cf31cf09bcfd9d4cf50389ae281323c9aa9648c81",
    languages: WHISPER_LANGUAGES,
    licence: APACHE,
    source: "https://huggingface.co/handy-computer/whisper-base-gguf",
    credit: "Whisper by OpenAI. GGUF conversion by Handy.",
  },
]);

/** Finds the spoken parts of a recording. Needed by every model above. */
export const VAD_MODEL: SpeechFile = Object.freeze({
  file: "silero-vad-v6.2-F32.gguf",
  url: hub("handy-computer/silero-vad-v6.2-gguf", "a9b2d61c20ae4ddf3644edb34969e8185a485448", "silero-vad-v6.2-F32.gguf"),
  size: 1_241_056,
  sha256: "0d871a800c420fdd5d1b17a3aea4296d1c39608f0ff4a9295eb76457eb1c88e6",
});
