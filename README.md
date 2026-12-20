# AIS Key Proxy (Google AI Studio Multi-Key Load Balancer)

A lightweight, zero-dependency Node.js OpenAI-compatible proxy for **Google AI Studio (Gemini API)** featuring multi-key rotation, automatic rate-limit cooldown, Web UI dashboard, and upstream proxy support.

[中文说明](#中文说明) | [English](#english)

---

## English

### Features
- **OpenAI-Compatible API**: Exposes `/v1/models` and `/v1/chat/completions` (streaming & non-streaming) for SillyTavern, Cherry Studio, Cline, etc.
- **Multi-Key Rotation & Cooldown**: Automatically rotates across multiple AI Studio API keys and puts rate-limited/failed keys into configurable cooldown.
- **Built-in Web Dashboard**: Manage keys, monitor per-model usage/errors, and update settings via `public/` web UI.
- **Upstream Proxy Support**: Route outbound requests through a local HTTP/SOCKS proxy.

### Quick Start
1. Ensure **Node.js 18+** is installed.
2. Copy `config.example.json` to `config.json` and fill in your own `accessToken`, `upstreamProxy` (if needed), and Google AI Studio API `keys`.
3. Run `node server.mjs` (or double-click `start.bat` on Windows).
4. Point your client Base URL to `http://127.0.0.1:8866/v1`.

### Security Notice
Never commit your real `config.json` or API keys to GitHub. `.gitignore` already excludes `config.json` and `*.log`.

---

## 中文说明

### 核心特性
- **标准 OpenAI 兼容接口**：提供 `/v1/models` 与 `/v1/chat/completions`（支持流式与非流式），可直接接入 SillyTavern、Cherry Studio、Cline 等客户端。
- **多 Key 轮询与自动冷却**：支持配置多个 Google AI Studio API Key，遇到限流或报错自动冷却并无缝切换下一个 Key。
- **内置 Web 管理面板**：通过浏览器访问本地端口即可可视化管理 Key、查看请求统计与状态。
- **上游代理支持**：支持配置本地 HTTP 代理端口，适配网络环境。

### 快速启动
1. 确保本机已安装 **Node.js 18+**。
2. 将 `config.example.json` 复制重命名为 `config.json`，填入自定义的 `accessToken`、本地代理地址（如需）以及你自己的 AI Studio API Key。
3. 运行 `node server.mjs`（Windows 可直接双击 `start.bat`）。
4. 在客户端填入接口地址 `http://127.0.0.1:8866/v1` 与你设置的 `accessToken` 即可使用。
