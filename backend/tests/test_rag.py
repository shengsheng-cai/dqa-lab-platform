"""
T-16: RAG 快取驗證測試
- chunk 數量相同但內容變更時，必須重新向量化
- 快取檔寫不進去時，已建好的條件照常使用；向量化失敗才清空
"""
import asyncio
import logging

import httpx
import numpy as np
import pytest

import app.rag as rag_module


def _run_async(coro):
    loop = asyncio.new_event_loop()
    try:
        return loop.run_until_complete(coro)
    finally:
        loop.close()


async def _fake_embed_ok(texts, task_type="RETRIEVAL_DOCUMENT"):
    return np.ones((len(texts), 4), dtype=np.float32)


@pytest.fixture
def empty_index(monkeypatch):
    """從還沒建索引的狀態開始，測完還原。"""
    monkeypatch.setattr(rag_module, "_CHUNKS", [])
    monkeypatch.setattr(rag_module, "_EMBEDDINGS", None)
    monkeypatch.setattr(rag_module, "_query_embed_cache", {})


def test_warmup_rag_rebuilds_cache_when_chunk_content_changes(tmp_path, monkeypatch):
    cache_path = tmp_path / "rag_cache.pkl"
    monkeypatch.setattr(rag_module, "RAG_CACHE_PATH", cache_path)

    chunks_v1 = [
        {
            "std_key": "IEC 60068",
            "ver_key": "2-1",
            "test_key": "A",
            "text": "條件 A",
            "raw": {"sop_id": "SOP-A"},
        },
        {
            "std_key": "IEC 60068",
            "ver_key": "2-2",
            "test_key": "B",
            "text": "條件 B",
            "raw": {"sop_id": "SOP-B"},
        },
    ]
    chunks_v2 = [
        {
            "std_key": "IEC 60068",
            "ver_key": "2-1",
            "test_key": "A",
            "text": "條件 A（已更新）",
            "raw": {"sop_id": "SOP-A"},
        },
        {
            "std_key": "IEC 60068",
            "ver_key": "2-2",
            "test_key": "B",
            "text": "條件 B",
            "raw": {"sop_id": "SOP-B"},
        },
    ]

    stage = {"value": 1}

    def _fake_build_chunks():
        return chunks_v1 if stage["value"] == 1 else chunks_v2

    embed_calls = {"count": 0}

    async def _fake_embed(texts, task_type="RETRIEVAL_DOCUMENT"):
        embed_calls["count"] += 1
        return await _fake_embed_ok(texts, task_type)

    monkeypatch.setattr(rag_module, "_build_chunks", _fake_build_chunks)
    monkeypatch.setattr(rag_module, "_embed", _fake_embed)

    rag_module._CHUNKS = []
    rag_module._EMBEDDINGS = None
    _run_async(rag_module.warmup_rag())
    assert embed_calls["count"] == 1

    stage["value"] = 2
    rag_module._CHUNKS = []
    rag_module._EMBEDDINGS = None
    _run_async(rag_module.warmup_rag())
    assert embed_calls["count"] == 2


def test_warmup_rag_keeps_conditions_when_cache_cannot_be_written(empty_index, tmp_path, monkeypatch, caplog):
    # 資料夾不存在，開檔就會失敗；條件用真的法規資料建，不用假的
    monkeypatch.setattr(rag_module, "RAG_CACHE_PATH", tmp_path / "不存在的資料夾" / "rag_cache.pkl")
    monkeypatch.setattr(rag_module, "_embed", _fake_embed_ok)

    with caplog.at_level(logging.WARNING, logger="app"):
        _run_async(rag_module.warmup_rag())

    assert len(rag_module.get_all_sop_ids()) == 78
    assert len(_run_async(rag_module.retrieve("低溫測試", top_k=5))) == 5
    warnings = [r.getMessage() for r in caplog.records]
    assert len(warnings) == 1
    assert "快取寫入失敗" in warnings[0]


def test_warmup_rag_clears_conditions_when_embedding_fails(empty_index, tmp_path, monkeypatch):
    async def _embed_fails(texts, task_type="RETRIEVAL_DOCUMENT"):
        raise RuntimeError("額度用完")

    cache_path = tmp_path / "rag_cache.pkl"
    monkeypatch.setattr(rag_module, "RAG_CACHE_PATH", cache_path)
    monkeypatch.setattr(rag_module, "_embed", _embed_fails)

    _run_async(rag_module.warmup_rag())

    assert rag_module._CHUNKS == []
    assert rag_module._EMBEDDINGS is None
    assert not cache_path.exists()


def test_get_client_limits_embedding_timeout_and_uses_ipv4(monkeypatch):
    captured = {}
    real_http_transport = httpx.HTTPTransport

    def _http_transport(**kwargs):
        captured["transport_options"] = kwargs
        return real_http_transport(**kwargs)

    class FakeGenAIClient:
        def __init__(self, **kwargs):
            captured.update(kwargs)

    monkeypatch.setattr(rag_module.genai, "Client", FakeGenAIClient)
    monkeypatch.setattr(rag_module.httpx, "HTTPTransport", _http_transport)
    rag_module._genai_client = None

    client = rag_module._get_client()

    assert isinstance(client, FakeGenAIClient)
    options = captured["http_options"]
    assert options.timeout == rag_module.GEMINI_EMBED_TIMEOUT_MS
    assert isinstance(options.httpx_client, httpx.Client)
    assert options.httpx_client.timeout.read == rag_module.GEMINI_EMBED_TIMEOUT_MS / 1000
    assert captured["transport_options"] == {"local_address": "0.0.0.0"}
    options.httpx_client.close()
    rag_module._genai_client = None
