"""Independent offline oracle. Never imports application/token-estimator code."""
import hashlib
import json
import socket
import sys


def deny_network(*args, **kwargs):
    raise RuntimeError("Offline reference: install tiktoken and pre-cache o200k_base first")


socket.socket = deny_network
import tiktoken  # noqa: E402

encoding = tiktoken.get_encoding("o200k_base")
raw_input = sys.stdin.buffer.read()
payload = json.loads(raw_input.decode("utf-8"))
results = []
for messages in payload["messages"]:
    # OpenAI Cookbook text-only chat framing convention; not a provider receipt.
    content_tokens = sum(len(encoding.encode(m["content"], disallowed_special=())) for m in messages)
    chat_tokens = 3 + sum(3 + len(encoding.encode(m["role"], disallowed_special=()))
                          + len(encoding.encode(m["content"], disallowed_special=())) for m in messages)
    results.append({"contentTokens": content_tokens, "chatTokens": chat_tokens})
texts = [encoding.encode(text, disallowed_special=()) for text in payload.get("texts", [])]
ranks = hashlib.sha256()
for token, rank in sorted(encoding._mergeable_ranks.items(), key=lambda pair: pair[1]):
    ranks.update(len(token).to_bytes(4, "little") + token + rank.to_bytes(4, "little"))
print(json.dumps({"implementation": "python-tiktoken", "version": tiktoken.__version__,
                  "requestSha256": hashlib.sha256(raw_input).hexdigest(),
                  "encoding": "o200k_base", "ranksSha256": ranks.hexdigest(),
                  "messages": results, "texts": texts}))
