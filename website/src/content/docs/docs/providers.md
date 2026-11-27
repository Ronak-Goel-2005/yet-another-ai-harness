---
title: Providers
description: Configure model profiles for hosted and compatible providers.
---

Set keys in your local shell before launching the CLI. Model IDs come from your account or endpoint. Use a model with streaming and function calling.

| Provider | Key variable | Configuration |
| --- | --- | --- |
| OpenAI | `OPENAI_API_KEY` | OpenAI Responses API |
| Anthropic | `ANTHROPIC_API_KEY` | Anthropic Messages API |
| Gemini | `GOOGLE_GENERATIVE_AI_API_KEY` | Google Gemini Developer API |
| OpenAI-compatible | A variable you specify, if needed | A Chat Completions base URL and a tool-capable model |

Add model profiles to your [user configuration](../configuration/). Replace each example model ID with one available to you.

The Gemini smoke test passed with `gemini-3.5-flash-lite`. The OpenAI-compatible smoke test used llama.cpp b12812 with Qwen3-1.7B-Q4_K_M and a context limit of 16,384. If the CLI reports that the current turn is too large, increase the profile's context limit within the limits of the model and endpoint. Repository instructions and the skill catalog count toward the turn's context.

```json
{
  "defaultModel": "openai/coding",
  "providers": {
    "local": {
      "type": "openai-compatible",
      "baseURL": "http://localhost:11434/v1"
    }
  },
  "models": {
    "openai/coding": { "model": "YOUR_OPENAI_MODEL_ID", "contextLimit": 32000 },
    "anthropic/coding": { "model": "YOUR_ANTHROPIC_MODEL_ID", "contextLimit": 32000 },
    "google/coding": { "model": "YOUR_GEMINI_MODEL_ID", "contextLimit": 32000 },
    "local/coding": { "model": "YOUR_LOCAL_MODEL_ID", "contextLimit": 8192 }
  }
}
```

Use `/model` to list profiles or `/model anthropic/coding` to select one. The selection applies to the next turn and keeps the session history. Live requests send the relevant context to the selected provider. For an endpoint requiring authentication, add `"keyEnv": "MY_ENDPOINT_KEY"` to its provider configuration and set the variable locally.
