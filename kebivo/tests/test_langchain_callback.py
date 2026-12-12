"""The optional callback works with a retriever and no model or network."""

import asyncio
import threading
from collections.abc import Callable
from fractions import Fraction
from typing import Any, cast
from unittest.mock import Mock

import pytest
from kebivo_client import Kebivo
from kebivo_client import langchain as callback_module
from langchain_core.documents import Document
from langchain_core.embeddings import Embeddings
from langchain_core.retrievers import BaseRetriever
from langchain_core.runnables import RunnableConfig
from langchain_core.vectorstores import VectorStore, VectorStoreRetriever


class FakeRetriever(BaseRetriever):
    documents: list[Document]

    def _get_relevant_documents(self, query: str, *, run_manager: Any) -> list[Document]:
        return self.documents


class FakeClient:
    def __init__(self, fails: bool = False) -> None:
        self.calls: list[tuple[str, list[str] | None]] = []
        self.fails = fails

    def report_gap(self, question: str, *, tags: list[str] | None = None) -> None:
        self.calls.append((question, tags))
        if self.fails:
            raise OSError("Kebivo unavailable")


def test_reports_only_empty_retrieval_and_uses_query() -> None:
    client = FakeClient()
    handler = callback_module.KebivoCallbackHandler(cast(Kebivo, client), project_tags=["support"])
    config: RunnableConfig = {"callbacks": [handler]}
    assert FakeRetriever(documents=[]).invoke("Where is the VPN guide?", config=config) == []
    assert FakeRetriever(documents=[Document(page_content="Guide")]).invoke(
        "Where is the handbook?", config=config
    ) == [Document(page_content="Guide")]
    assert handler.flush(5)
    assert client.calls == [("Where is the VPN guide?", ["support"])]
    assert handler._queries == {}


def scored(*scores: Any) -> list[Document]:
    return [
        Document(page_content=f"doc {index}", metadata={} if score is None else {"score": score})
        for index, score in enumerate(scores)
    ]


@pytest.mark.parametrize(
    ("documents", "reported"),
    [
        ([], True),
        (scored(0.1, 0.49), True),
        # Real but not int or float, like NumPy's float32 from FAISS.
        (scored(Fraction(1, 10)), True),
        (scored(Fraction(1, 2)), False),
        (scored(0.1, 0.5), False),
        (scored(0.9), False),
        (scored(0.1, None), False),
        (scored(None), False),
        (scored("0.1"), False),
        (scored(True), False),
        (scored(float("nan")), False),
    ],
)
def test_min_score_reports_only_when_every_document_is_weak(
    documents: list[Document], reported: bool
) -> None:
    client = FakeClient()
    handler = callback_module.KebivoCallbackHandler(
        cast(Kebivo, client), is_gap=callback_module.min_score(0.5)
    )
    result = FakeRetriever(documents=documents).invoke("Q", config={"callbacks": [handler]})
    assert result == documents
    assert handler.flush(5)
    assert client.calls == ([("Q", None)] if reported else [])


class OneNoteStore(VectorStore):
    """Scores the one note 1.0 for expense questions and 0.0 otherwise, without numpy."""

    def similarity_search_with_score(
        self, query: str, k: int = 4, **kwargs: Any
    ) -> list[tuple[Document, float]]:
        return [(Document(page_content="The expense limit is $180."), float("expense" in query))]

    def similarity_search(self, query: str, k: int = 4, **kwargs: Any) -> list[Document]:
        return [doc for doc, _ in self.similarity_search_with_score(query, k)]

    def _select_relevance_score_fn(self) -> Callable[[float], float]:
        return lambda similarity: similarity

    @classmethod
    def from_texts(
        cls, texts: list[str], embedding: Embeddings, metadatas: Any = None, **kwargs: Any
    ) -> "OneNoteStore":
        raise NotImplementedError


class ScoredRetriever(VectorStoreRetriever):
    """The documented retriever: both the sync and async paths record the score."""

    def _get_relevant_documents(
        self, query: str, *, run_manager: Any, **kwargs: Any
    ) -> list[Document]:
        pairs = self.vectorstore.similarity_search_with_relevance_scores(
            query, **self.search_kwargs | kwargs
        )
        return [
            doc.model_copy(update={"metadata": {**doc.metadata, "score": score}})
            for doc, score in pairs
        ]

    async def _aget_relevant_documents(
        self, query: str, *, run_manager: Any, **kwargs: Any
    ) -> list[Document]:
        pairs = await self.vectorstore.asimilarity_search_with_relevance_scores(
            query, **self.search_kwargs | kwargs
        )
        return [
            doc.model_copy(update={"metadata": {**doc.metadata, "score": score}})
            for doc, score in pairs
        ]


def test_documented_scored_retriever_reports_from_sync_and_async_code() -> None:
    client = FakeClient()
    handler = callback_module.KebivoCallbackHandler(
        cast(Kebivo, client), is_gap=callback_module.min_score(0.5)
    )
    retriever = ScoredRetriever(vectorstore=OneNoteStore(), search_kwargs={"k": 1})
    config: RunnableConfig = {"callbacks": [handler]}
    assert retriever.invoke("expense limit?", config=config)[0].metadata["score"] == 1.0
    assert retriever.invoke("sync VPN?", config=config)[0].metadata["score"] == 0.0
    weak = asyncio.run(retriever.ainvoke("async VPN?", config=config))
    assert weak[0].metadata["score"] == 0.0
    assert handler.flush(5)
    assert client.calls == [("sync VPN?", None), ("async VPN?", None)]


def test_min_score_reads_a_custom_metadata_key() -> None:
    is_gap = callback_module.min_score(0.5, key="relevance")
    assert is_gap([Document(page_content="a", metadata={"relevance": 0.2, "score": 0.9})])
    assert not is_gap([Document(page_content="a", metadata={"score": 0.1})])
    with pytest.raises(ValueError):
        callback_module.min_score(float("inf"))
    with pytest.raises(TypeError):
        callback_module.min_score(cast(float, "0.5"))


def test_failing_gap_predicate_does_not_break_retriever(monkeypatch: Any) -> None:
    client = FakeClient()

    def broken(_documents: Any) -> bool:
        raise KeyError("score")

    handler = callback_module.KebivoCallbackHandler(cast(Kebivo, client), is_gap=broken)
    logged = Mock()
    monkeypatch.setattr(callback_module.logger, "exception", logged)
    documents = scored(0.1)
    assert FakeRetriever(documents=documents).invoke("Q", config={"callbacks": [handler]}) == (
        documents
    )
    assert handler.flush(5)
    assert client.calls == []
    assert handler._queries == {}
    logged.assert_called_once_with("Could not report Kebivo retrieval gap")


def test_reporting_failure_does_not_break_retriever(monkeypatch: Any) -> None:
    client = FakeClient(fails=True)
    handler = callback_module.KebivoCallbackHandler(cast(Kebivo, client))
    logged = Mock()
    monkeypatch.setattr(callback_module.logger, "exception", logged)
    result = FakeRetriever(documents=[]).invoke("Missing answer", config={"callbacks": [handler]})
    assert result == []
    assert handler.flush(5)
    assert client.calls == [("Missing answer", None)]
    logged.assert_called_once_with("Could not report Kebivo retrieval gap")


def test_slow_reporting_does_not_delay_retriever() -> None:
    release = threading.Event()
    client = Mock()
    client.report_gap.side_effect = lambda *args, **kwargs: release.wait(5)
    handler = callback_module.KebivoCallbackHandler(cast(Kebivo, client))
    assert FakeRetriever(documents=[]).invoke("Slow", config={"callbacks": [handler]}) == []
    release.set()
    assert handler.flush(5)
    client.report_gap.assert_called_once_with("Slow", tags=None)


def test_queue_drops_without_blocking(monkeypatch: Any) -> None:
    from uuid import uuid4

    release = threading.Event()
    started = threading.Event()
    client = Mock()

    def block(*_args: Any, **_kwargs: Any) -> None:
        started.set()
        release.wait(5)

    client.report_gap.side_effect = block
    handler = callback_module.KebivoCallbackHandler(cast(Kebivo, client))
    warning = Mock()
    monkeypatch.setattr(callback_module.logger, "warning", warning)
    try:
        first = uuid4()
        handler.on_retriever_start({}, "first", run_id=first)
        handler.on_retriever_end([], run_id=first)
        assert started.wait(1)
        for index in range(101):
            run_id = uuid4()
            handler.on_retriever_start({}, str(index), run_id=run_id)
            handler.on_retriever_end([], run_id=run_id)
        warning.assert_called_once_with("Kebivo report queue full; dropping retrieval gap")
        assert not handler.flush(0.01)
    finally:
        release.set()
        assert handler.flush(5)
    assert client.report_gap.call_count == 101
