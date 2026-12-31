[English](README.md) | [简体中文](README.zh-CN.md)

# Python 接入指南（基于 UAO 本地 HTTP 代理）

Usage-Aware Optimizer 为 Python Agent（`OpenAI SDK`、`Anthropic SDK`、`LangGraph`、`AutoGen` 或零依赖 `uao_client.py`）提供零第三方依赖的本地透明 HTTP 代理接入方案。

## 1. 启动本地代理

以下示例使用 OpenAI。先在源码根目录用 Node.js 20+ 启动，另开终端运行 Python。密钥通过客户端的 `OPENAI_API_KEY` 环境变量读取。健康检查不会调用模型，发送聊天请求可能计费。

```bash
node bin/uao.js proxy --upstream https://api.openai.com --port 8787 --provider openai
```

## 2. 方案 A：使用零依赖 `UaoProxyClient`

```python
import os
from python.uao_client import UaoProxyClient

client = UaoProxyClient(
    proxy_url="http://127.0.0.1:8787",
    session_id="coding-session-1",
    scene="coding",
    api_key=os.environ["OPENAI_API_KEY"],
)

print(client.health())

res = client.chat_completions(
    model="gpt-4o-mini",
    messages=[
        {"role": "system", "content": "Be concise."},
        {"role": "user", "content": "Summarize cache prefix stability."},
    ],
)
print(res["headers"].get("x-uao-cache-intact"), res["data"])
print(client.metrics())
```

## 3. 方案 B：OpenAI Python SDK

```python
import os
from openai import OpenAI

client = OpenAI(
    base_url="http://127.0.0.1:8787/v1",
    api_key=os.environ["OPENAI_API_KEY"],
    default_headers={
        "x-session-id": "langgraph-run-42",
        "x-agent-scene": "coding",
    },
)
```
