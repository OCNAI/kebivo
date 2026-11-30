# /// script
# requires-python = ">=3.10"
# dependencies = ["langchain-core>=1.0", "numpy"]
# ///
"""Compare three retriever setups and report weak retrievals to Kebivo.

Run from the repository root with the SDK's LangChain extra:

    uv run --with './sdk/python[langchain]' examples/frameworks/langchain/weak_retrieval.py
"""

import json
import os
import re
import zlib

from kebivo_client import Kebivo
from kebivo_client.langchain import KebivoCallbackHandler, min_score
from langchain_core.embeddings import Embeddings
from langchain_core.vectorstores import InMemoryVectorStore, VectorStoreRetriever

NOTES = [
    "The expense policy allows hotel reimbursement up to $180 per night.",
    "The travel policy requires manager approval before booking flights.",
]
QUESTIONS = ["What is the hotel reimbursement limit?", "How do I reset my corporate VPN?"]
THRESHOLD = 0.5


class WordEmbeddings(Embeddings):
    """Bag-of-words vectors, so the example needs no embedding model."""

    def embed_query(self, text):
        vector = [0.0] * 64
        for word in re.findall(r"[a-z0-9]+", text.lower()):
            vector[zlib.crc32(word.encode()) % 64] += 1
        return vector

    def embed_documents(self, texts):
        return [self.embed_query(text) for text in texts]


class Store(InMemoryVectorStore):
    # InMemoryVectorStore has no relevance scores. Chroma, FAISS, PGVector and most
    # other stores provide them, so you do not need this class.
    def _select_relevance_score_fn(self):
        return lambda similarity: similarity


class ScoredRetriever(VectorStoreRetriever):
    """Return the top k documents with their relevance score in metadata["score"].

    Override both methods: LangGraph async nodes call ainvoke, which uses the async one.
    """

    def _get_relevant_documents(self, query, *, run_manager, **kwargs):
        pairs = self.vectorstore.similarity_search_with_relevance_scores(
            query, **self.search_kwargs | kwargs
        )
        return [
            doc.model_copy(update={"metadata": {**doc.metadata, "score": score}})
            for doc, score in pairs
        ]

    async def _aget_relevant_documents(self, query, *, run_manager, **kwargs):
        pairs = await self.vectorstore.asimilarity_search_with_relevance_scores(
            query, **self.search_kwargs | kwargs
        )
        return [
            doc.model_copy(update={"metadata": {**doc.metadata, "score": score}})
            for doc, score in pairs
        ]


def main():
    url = os.environ.get("KEBIVO_URL", "http://127.0.0.1:8000")
    client = Kebivo(url, os.environ["KEBIVO_TOKEN"])
    store = Store.from_texts(NOTES, WordEmbeddings())
    # Each tuple: name, retriever, handler.
    setups = [
        ("default as_retriever()", store.as_retriever(search_kwargs={"k": 2}), None),
        (
            "similarity_score_threshold",
            store.as_retriever(
                search_type="similarity_score_threshold",
                search_kwargs={"k": 2, "score_threshold": THRESHOLD},
            ),
            None,
        ),
        (
            "min_score",
            ScoredRetriever(vectorstore=store, search_kwargs={"k": 2}),
            min_score(THRESHOLD),
        ),
    ]
    handlers = []
    for name, retriever, is_gap in setups:
        handler = KebivoCallbackHandler(client, project_tags=["langchain"], is_gap=is_gap)
        handlers.append(handler)
        for question in QUESTIONS:
            docs = retriever.invoke(question, config={"callbacks": [handler]})
            scores = [round(doc.metadata["score"], 2) for doc in docs if "score" in doc.metadata]
            print(
                json.dumps(
                    {"setup": name, "question": question, "documents": len(docs), "scores": scores}
                )
            )
    for handler in handlers:
        handler.flush(timeout=10)
    read_token = os.environ.get("KEBIVO_READ_TOKEN")
    if read_token:
        page = Kebivo(url, read_token).list_open_gaps(limit=5)
        print(json.dumps(page, indent=2))


if __name__ == "__main__":
    main()
