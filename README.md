# Pi Council Extension

Experimental implementation of the Multi-Agent Democratic Implementation Workflow PRD.

## Installation

You do **not** have to publish this package to npm. Pi can install packages directly from git.

Install globally from GitHub:

```bash
pi install git:github.com/gmiroshnykov/pi-council
```

Or pin to a tag/commit:

```bash
pi install git:github.com/gmiroshnykov/pi-council@v0.1.0
```

Install for only the current project:

```bash
pi install -l git:github.com/gmiroshnykov/pi-council
```

For local development without installing:

```bash
pi -e /Users/gmiroshnykov/Projects/pi-council
```

After installing or changing the extension, restart Pi or run:

```text
/reload
```

Publishing to npm is optional. It is useful for versioned releases and package-gallery discoverability, but git installation is enough for normal use.

## Command

```text
/council <task>
```

The command creates a council run under `.pi/council-runs/<timestamp>/`, spawns three independent Pi SDK worker sessions, and runs:

1. planning Q&A;
2. parallel execution;
3. peer review;
4. one iteration round;
5. ordered-preference voting with Borda aggregation;
6. final report generation;
7. optional winning patch adoption for read-write runs.

## Configuration

Council loads config in this order, with later files overriding earlier files:

1. built-in defaults;
2. global config: `~/.pi/agent/council.json` or `$PI_CODING_AGENT_DIR/council.json`;
3. project config: `.pi/council.json`.

Example config:

```json
{
  "planningRounds": 1,
  "iterationRounds": 1,
  "artifactRoot": ".pi/council-runs",
  "readWrite": "ask",
  "workerModels": [
    {
      "name": "brave-panda",
      "provider": "openai-codex",
      "model": "gpt-5.4",
      "thinkingLevel": "medium"
    },
    {
      "name": "clever-otter",
      "provider": "anthropic",
      "model": "claude-sonnet-4-5",
      "thinkingLevel": "medium"
    },
    {
      "name": "steady-lynx",
      "provider": "google",
      "model": "gemini-2.5-pro",
      "thinkingLevel": "medium"
    }
  ]
}
```

`readWrite` can be `ask`, `always`, or `never`.

Project configs may override only the fields they need. For example, to keep the global worker identities but force advisory mode in one repo:

```json
{
  "readWrite": "never"
}
```

## Current limitations

- Workers have static pseudonymized identities by default: one OpenAI-backed, one Anthropic-backed, and one Google-backed. Workers are only told pseudonyms, not provider/model identity.
- Worker session history is not yet saved as separate JSONL files in the run directory.
- Peer feedback routing is verbatim but still coarse-grained; structured feedback ID parsing is not enforced.
- Iteration is fixed to the configured max round count; full opt-out/non-blocking convergence remains TODO.
- Patch adoption uses `git diff --binary` after `git add -N .`; advanced base-drift/conflict UX remains TODO.
