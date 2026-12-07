# 工作区文件读写 MCP（`filesystem-readonly`）

载荷 `mcp.json` 使用 Shiko 原生 stdio 声明，通过 `npx` 启动固定版本的 `@modelcontextprotocol/server-filesystem`。采用时选择目标工作区，以该绝对路径替换 `${WORKSPACE_DIR}`。

固定版本的服务提供读、写、编辑和移动文件操作。包 ID 保留旧标识 `filesystem-readonly`。需要只读访问时，请把工作区以只读卷挂载给服务进程，并将配置中的占位符替换为挂载路径。[上游版本的文件操作与只读挂载说明](https://github.com/modelcontextprotocol/servers/blob/0155af3069fb6d593165037a28703cb3a595cf67/src/filesystem/README.md)
