# Playwright 浏览器 MCP

模型通过官方 Playwright MCP 的可访问性树操作浏览器，用于页面检查和端到端验证。首次运行由 npx 获取固定版本 `@playwright/mcp@0.0.77`。

在 macOS 的 Shiko 工作区沙箱内可直接运行。运行时只读复用系统 Chrome 或宿主的 `~/Library/Caches/ms-playwright`。如需在宿主预装 Chromium，请运行 `npx playwright install chromium`。
