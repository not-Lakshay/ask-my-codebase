Models: qwen3.5:4b, qwen3-embedding:0.6b, jinaai/jina-reranker-v1-turbo-en

| Chunks | Search | Right in top 1 | Right in top 5 | MRR | Average time |
|---|---|---|---|---|---|
| fixed windows | vector | 6/30 | 21/30 | 0.40 | 48 ms |
| functions | vector | 17/30 | 28/30 | 0.69 | 46 ms |
| functions | keyword | 2/30 | 11/30 | 0.19 | 4 ms |
| functions | hybrid | 9/30 | 21/30 | 0.48 | 52 ms |
| functions | rerank | 12/30 | 21/30 | 0.53 | 787 ms |
