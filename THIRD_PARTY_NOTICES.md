# Third-party notices

Tokmon Desktop adapts provider vector marks and compact reset-duration behavior from
[OpenUsage](https://github.com/robinebers/openusage), licensed under the MIT License:

MIT License

Copyright (c) 2026 Robin Ebers

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.

---

Tokmon's web and marketing interfaces bundle JetBrains Mono (Copyright 2020
The JetBrains Mono Project Authors) and Departure Mono (Copyright 2022-2024
Helena Zhang). Both are distributed under the SIL Open Font License 1.1. The
complete license text is included at `site/public/fonts/OFL.txt`.

---

Tokmon's marketing site adapts the page structure and interaction grammar of
[T3 Code](https://github.com/pingdotgg/t3code), licensed under the MIT License.
Tokmon uses its own product copy, screenshots, provider artwork, claims, and
visual theme.

MIT License

Copyright (c) 2026 T3 Tools Inc.

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.

---

Tokmon's provider readers port logic (re-implemented in TypeScript, not copied
verbatim) from the following MIT-licensed projects:

- [T3 Code](https://github.com/pingdotgg/t3code), Copyright (c) 2026 T3 Tools
  Inc. (license text above): the Antigravity conversation-store decoder, model
  table and `agy usage --json` handling; Claude transcript merge rules and
  spend precedence; Codex request-ledger billing, fork suppression and
  rate-limit window classification; Cursor usage-event pagination and account
  scopes; Grok `turn_completed` parsing and long-context tiering; opencode fork
  dedupe and OpenCode Go quota handling; pi entry types and fork dedupe.
- [CodexBar](https://github.com/steipete/CodexBar), Copyright (c) 2026 Peter
  Steinberger: Antigravity quota-summary parsing and agy install paths; Claude
  config paths, scoped limits and reset-grant rules; Codex `wham/usage` field
  precedence and app-server invocation; Cursor credential decoding and weekly
  allowance rules; Copilot quota-snapshot rules; Gemini tier resolution and
  consumer-tier shutdown detection; Grok billing payload and ACP client contract.
- [ccusage](https://github.com/ryoppippi/ccusage), Copyright (c) 2025 ryoppippi:
  Claude progress-line unwrapping and dedupe; Copilot CLI session-state
  accounting; Grok session discovery and SKU normalization; opencode data-root
  and compaction rules; selected model prices from its models.dev snapshot.

Gemini session handling follows the record layout of
[Gemini CLI](https://github.com/google-gemini/gemini-cli) (Apache-2.0); no code
was copied from it.
