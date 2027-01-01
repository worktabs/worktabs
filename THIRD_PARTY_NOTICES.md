# Third-party notices

Worktabs is licensed under the MIT License (see [LICENSE](LICENSE)). This file lists the third-party software that the Worktabs installer and zips contain, and the software that Worktabs downloads at run time.

## Included in the installer and zips

### Electron

- License: MIT
- Copyright (c) Electron contributors, Copyright (c) 2013-2020 GitHub Inc.
- https://github.com/electron/electron

Electron contains Chromium, Node.js, and other open source components. On Windows, electron-builder places their licenses next to `Worktabs.exe` as `LICENSE.electron.txt` and `LICENSES.chromium.html`. The same texts are in each [Electron release](https://github.com/electron/electron/releases) (`LICENSE` and `LICENSES.chromium.html` in the release zips).

### Extension import dependencies

The installer also includes [yauzl](https://github.com/thejoshwolfe/yauzl) (MIT), [adm-zip](https://github.com/cthackers/adm-zip) (MIT), [fast-xml-parser](https://github.com/NaturalIntelligence/fast-xml-parser) (MIT), and [node-semver](https://github.com/npm/node-semver) (ISC), with their runtime dependencies. Their license files are included with the packaged Node modules.

### Rust crates in worktabs-core

The outbound core (`resources/native/worktabs-core`) links Rust crates under the MIT, Apache-2.0 and Unicode-3.0 licenses, among them [tokio](https://github.com/tokio-rs/tokio), [mio](https://github.com/tokio-rs/mio), [serde](https://github.com/serde-rs/serde), [serde_json](https://github.com/serde-rs/json), [httparse](https://github.com/seanmonstar/httparse), [url](https://github.com/servo/rust-url) and the [ICU4X](https://github.com/unicode-org/icu4x) crates it uses for international domain names. `resources/native/worktabs-core-licenses.txt` lists each crate with its version and its license texts. The build writes it from the crates it links.

### Conversation provider marks

Worktabs uses the Claude starburst and Codex app icon to identify the two providers. These marks belong to Anthropic and OpenAI, respectively, and are not covered by Worktabs' MIT License. Worktabs is not affiliated with or endorsed by either company.

- Claude: the original 24px path from `resources/claude-logo.svg` in Anthropic's Claude Code extension, version 2.1.286 ([official distribution](https://open-vsx.org/extension/Anthropic/claude-code)).
- Codex: the [Codex color SVG](https://github.com/lobehub/lobe-icons/blob/c71762f85b4eb965f369de91a1063cd5cebbd623/packages/static-svg/icons/codex-color.svg) from LobeHub Icons, distributed under the [MIT License](https://github.com/lobehub/lobe-icons/blob/c71762f85b4eb965f369de91a1063cd5cebbd623/LICENSE). Worktabs removes the white background and keeps the original gradient. The icon identifies the connected product. The software license does not grant trademark rights. See [OpenAI brand guidelines](https://openai.com/brand/).

```text
MIT License

Copyright (c) 2023 LobeHub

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
```

### Code written for Worktabs

`claude-wrap.exe` (built from `native/ClaudeWrap.cs` and `native/ChildProcess.cs`) and the helper extension (`worktabs-helper-*.vsix`, built from `helper-extension/`) are part of Worktabs and are under the same MIT License.

The Windows installer is built with NSIS (zlib License), which needs no notice in the installer.

## Downloaded at run time (not included)

Worktabs does not ship the following. It downloads them on the user's machine when it starts or updates, and each is used under its own license.

| Software | Source | License |
|---|---|---|
| code-server | GitHub releases of [coder/code-server](https://github.com/coder/code-server) | MIT |
| What’s My Agent Doing (optional) | [Charonyuu/whatsmyagentdoing](https://github.com/Charonyuu/whatsmyagentdoing) on GitHub | MIT |
| Rungraph (optional) | [rungraph](https://www.npmjs.com/package/rungraph) on npm | MIT |
| Claude Code extension (`anthropic.claude-code`) | [Open VSX](https://open-vsx.org/extension/Anthropic/claude-code) | Anthropic's license ([terms](https://www.anthropic.com/legal/commercial-terms)) |
| Japanese language pack (`MS-CEINTL.vscode-language-pack-ja`) | [Open VSX](https://open-vsx.org/extension/MS-CEINTL/vscode-language-pack-ja) | MIT |

The Claude Code extension is not part of Worktabs. Using it needs your own Claude account, and you must follow Anthropic's terms of service. Worktabs is not affiliated with or endorsed by Anthropic.
