<div align="center">

<img src="assets/icon.svg" width="96" height="96" alt="Grammar Fixer icon">

# Grammar Fixer for Vencord

Fix the grammar of your Discord messages and get reply suggestions.

[![Vencord userplugin](https://img.shields.io/badge/Vencord-userplugin-5865F2?logo=discord&logoColor=white)](https://vencord.dev)
[![Release](https://img.shields.io/github/v/release/ve3dy/vencord-grammar-fixer)](https://github.com/ve3dy/vencord-grammar-fixer/releases)
[![License: GPL-3.0](https://img.shields.io/badge/license-GPL--3.0-blue)](LICENSE)

<img src="assets/chatbar.png" alt="Fix Grammar button in the chat bar" width="100%">

</div>

## Features

- **Fix Grammar**: click the button in the chat bar to check your message. Each change previews inline so you can keep, ignore, bulk-toggle, retry, or apply with `Ctrl+Enter`.
- **Suggest Reply**: right-click a message, jot down what you want to say in any language, and get it back as a polished reply you can copy or insert directly.
- **Writing styles**: Minimal changes, Casual, Concise or Formal — switchable globally in Settings or per message right inside the modal.
- Mentions, emojis, links and code in what you write are kept out of AI requests and come back unchanged.

<table>
  <tr>
    <td width="50%"><img src="assets/fix.png" alt="Fix Grammar"></td>
    <td width="50%"><img src="assets/reply.png" alt="Suggest Reply"></td>
  </tr>
</table>

## Providers

<img src="assets/settings.png" alt="Settings" align="right" width="42%">

- **LanguageTool**: free, no account needed.
- **Any API key provider**: 220+ from [models.dev](https://models.dev), like OpenAI, Anthropic, Google, DeepSeek and OpenRouter.
- **Custom**: any OpenAI-compatible server, including local ones like Ollama.
- **Subscription sign in**: Claude, ChatGPT, GitHub Copilot, Google Antigravity (official ACP), Gemini CLI, xAI Grok, Kimi Code (China & Global), Cursor and more.

Keys and sign ins are stored outside Discord using the OS keyring when available (Settings warns if keyring encryption is unavailable). Text is only sent when you use Fix Grammar or Suggest Reply (optional hover prefetch is off by default in Settings).

<br clear="right">

### Google Antigravity (ACP)

Google Antigravity uses Google's official [Antigravity CLI](https://antigravity.google) (`agy`) over the Agent Client Protocol (ACP) in an isolated per-account directory with tools disabled:

1. Install `agy` from [antigravity.google](https://antigravity.google) (or set `AGY_ACP_BIN` if it is outside your default `PATH`).
2. In GrammarFixer settings, pick **Google Antigravity (ACP) (sign in)**, complete the browser sign in, and choose a model such as **Gemini 4 Neon** or **Gemini 4 Hydrogen**.

## Install

Needs a [source build of Vencord](https://docs.vencord.dev/installing/). From your Vencord folder:

```bash
git clone https://github.com/ve3dy/vencord-grammar-fixer.git src/userplugins/grammarFixer
pnpm build
```

Then fully quit Discord (Ctrl+R isn't enough), open it again, and enable **GrammarFixer** in Vencord's plugin settings.

To update, run `git pull` in `src/userplugins/grammarFixer`, then `pnpm build` and restart Discord.

Prefer a script? From a clone of this repo, run `./install.sh /path/to/Vencord` on macOS or Linux, or `.\install.ps1 -VencordPath C:\path\to\Vencord` on Windows.

## License

[GPL-3.0-or-later](LICENSE). Not affiliated with Vencord or Discord.

Sign in flows are ported from [oh-my-pi](https://github.com/can1357/oh-my-pi) (MIT, see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)), the provider list comes from [models.dev](https://models.dev), and free checks are by [LanguageTool](https://languagetool.org).
