[English](README.md) | [简体中文](README.zh-CN.md)

# Python Integration Guide (via UAO Local HTTP Proxy)

Usage-Aware Optimizer provides zero-dependency local HTTP proxy integration for Python agents (`OpenAI SDK`, `Anthropic SDK`, `LangGraph`, `AutoGen`, or `uao_client.py`).

## 1. Start the Local Proxy

These examples use OpenAI. Start Node.js 20+ at the source root and run Python in another terminal. The client reads `OPENAI_API_KEY` from its environment. Health checks are local. Chat requests can incur charges.

```bash
node bin/uao.js proxy --upstream https://api.openai.com --port 8787 --provider openai
```

## 2. Option A: Use Zero-Dependency `UaoProxyClient`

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

## 3. Option B · OpenAI Python SDK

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
