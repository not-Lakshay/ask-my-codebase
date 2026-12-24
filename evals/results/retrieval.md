Models: qwen3.5:4b, qwen3-embedding:0.6b, jinaai/jina-reranker-v1-turbo-en

| Asking by | Chunks | Search | Right in top 1 | Right in top 5 | MRR | Average time |
|---|---|---|---|---|---|---|
| meaning | fixed windows | vector | 6/30 | 21/30 | 0.40 | 60 ms |
| meaning | functions | vector | 17/30 | 28/30 | 0.69 | 57 ms |
| meaning | functions | keyword | 2/30 | 11/30 | 0.19 | 7 ms |
| meaning | functions | hybrid | 9/30 | 21/30 | 0.48 | 79 ms |
| meaning | functions | hybrid + rerank | 12/30 | 21/30 | 0.53 | 714 ms |
| meaning | functions | vector + rerank | 12/30 | 20/30 | 0.52 | 829 ms |
| meaning | functions | default | 17/30 | 28/30 | 0.69 | 60 ms |
| name | functions | vector | 13/30 | 28/30 | 0.64 | 53 ms |
| name | functions | keyword | 14/30 | 26/30 | 0.61 | 1 ms |
| name | functions | hybrid | 17/30 | 27/30 | 0.72 | 70 ms |
| name | functions | hybrid + rerank | 24/30 | 30/30 | 0.88 | 763 ms |
| name | functions | vector + rerank | 21/30 | 28/30 | 0.80 | 731 ms |
| name | functions | default | 26/30 | 30/30 | 0.92 | 79 ms |
