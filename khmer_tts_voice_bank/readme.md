# Khmer TTS Voice Bank

## Automatic operation

Start the backend normally. About 1.5 seconds after it starts listening, it begins a background sync; no seed or mirror command is needed. The default bank is this project folder, `khmer_tts_voice_bank\`, and Git ignores its generated audio.

On startup, the backend merges missing entries from the old `E:\khmer_tts_voice_bank` folder when it is available, seeds verified 1x audio from existing dramas, then generates missing opposite-voice entries one at a time. These tasks yield between entries and wait while interactive TTS work is active. New phrases are saved automatically and queued for opposite-voice generation by default.

The background work may take time and needs Edge TTS network access. It does not delay the server from starting. Voice Bank hits avoid calling Edge TTS; actual lookup and file-copy time depends on the computer and disk.

## Configuration

To turn off automatic opposite-voice generation for newly synthesized phrases, add this to `backend\.env` and restart the backend:

```env
TTS_VOICE_BANK_MIRROR_BOTH=false
```

The startup sync still fills missing opposite-voice entries already in the bank. To store the bank somewhere else, set `TTS_VOICE_BANK_DIR` in `backend\.env`.
