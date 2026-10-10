# 컴퓨터·AI 기초 출처 색인

조사일: 2026-10-10. 기관·표준 문서 또는 전문 학술 개설의 해당 논의를 확인했다. 원문 전문·도표·문제는 재배포하지 않는다.

- [MIT 6.006: Algorithmic Thinking](https://ocw.mit.edu/courses/6-006-introduction-to-algorithms-fall-2011/resources/mit6_006f11_lec01/) — Lecture 1: problem size and algorithm analysis
  사용 문서: [알고리즘과 시간·공간 복잡도](./complexity.md)
- [Python: Data Structures](https://docs.python.org/3/tutorial/datastructures.html) — 5.1–5.5: lists, stacks, queues, dictionaries
  사용 문서: [리스트·스택·큐](./lists-stacks-queues.md)
- [MIT 6.006: Insertion and Merge Sort](https://ocw.mit.edu/courses/6-006-introduction-to-algorithms-fall-2011/resources/mit6_006f11_lec03/) — Lecture 3: sorting algorithms
  사용 문서: [정렬과 비교 기준](./sorting.md)
- [MIT 6.006: Binary Search Trees](https://ocw.mit.edu/courses/6-006-introduction-to-algorithms-fall-2011/resources/mit6_006f11_lec05/) — Lecture 5: binary search tree operations
  사용 문서: [트리·이진 탐색 트리](./trees.md)
- [MIT 6.006: Hashing with Chaining](https://ocw.mit.edu/courses/6-006-introduction-to-algorithms-fall-2011/resources/mit6_006f11_lec08/) — Lecture 8: collisions and chaining
  사용 문서: [해시 테이블과 충돌](./hash-tables.md)
- [MIT 6.006: Lecture Notes](https://ocw.mit.edu/courses/6-006-introduction-to-algorithms-fall-2011/pages/lecture-notes/) — Unit 5: graph traversal and shortest paths
  사용 문서: [그래프·노드·간선·탐색](./graphs.md)
- [MIT: xv6 Operating System Book, rev5](https://pdos.csail.mit.edu/6.1810/2025/xv6/book-riscv-rev5.pdf) — Chapters 1, 2, 7, 8: OS interfaces, isolation, scheduling, file systems
  사용 문서: [운영체제와 자원 격리](./operating-systems.md) · [프로세스·스케줄링·동시성](./processes.md)
- [Linux Kernel: Memory Management Concepts](https://www.kernel.org/doc/html/latest/admin-guide/mm/concepts.html) — Virtual memory, pages and page cache
  사용 문서: [가상 메모리·페이지·캐시](./virtual-memory.md)
- [IETF RFC 9293: TCP](https://www.rfc-editor.org/rfc/rfc9293) — 3: sequence numbers, retransmission and flow control
  사용 문서: [TCP와 신뢰성 있는 바이트 전송](./tcp.md)
- [IETF RFC 9110: HTTP Semantics](https://www.rfc-editor.org/rfc/rfc9110.html) — 9, 15: methods and status codes
  사용 문서: [HTTP 요청·응답·멱등성](./http.md)
- [IETF RFC 1034: Domain Names](https://www.rfc-editor.org/rfc/rfc1034) — 3–5: name spaces, caching and resolvers
  사용 문서: [DNS 이름 해석과 캐시](./dns.md)
- [IETF RFC 8446: TLS 1.3](https://www.rfc-editor.org/rfc/rfc8446) — 2, 4: handshake and authentication
  사용 문서: [TLS와 통신 상대 인증](./tls.md)
- [PostgreSQL: SQL Tutorial](https://www.postgresql.org/docs/current/tutorial-sql.html) — Chapter 2: tables, queries and joins
  사용 문서: [관계형 데이터베이스·SQL·조인](./sql.md)
- [PostgreSQL: Transactions](https://www.postgresql.org/docs/current/tutorial-transactions.html) — 3.4: BEGIN, COMMIT and ROLLBACK
  사용 문서: [트랜잭션·커밋·롤백](./transactions.md)
- [PostgreSQL: Indexes](https://www.postgresql.org/docs/current/indexes.html) — Chapter 11: index types and usage
  사용 문서: [데이터베이스 색인과 조회 비용](./indexes.md)
- [PostgreSQL: Backup and Restore](https://www.postgresql.org/docs/current/backup.html) — Chapter 25: dump, file-system backup and continuous archiving
  사용 문서: [백업·복구·복원 검증](./backup-restore.md)
- [Google: The Google File System](https://research.google/pubs/the-google-file-system/) — 2003 paper: replication, component failures and consistency
  사용 문서: [분산 시스템·복제·부분 장애](./distributed-systems.md)
- [NIST SP 800-53 Rev.5](https://csrc.nist.gov/pubs/sp/800/53/r5/upd1/final) — Access control, identification, authentication and audit families
  사용 문서: [인증·인가·최소 권한](./access-control.md) · [프롬프트 주입과 자료의 신뢰 경계](./prompt-injection.md)
- [Stanford IR Book: Boolean Retrieval](https://nlp.stanford.edu/IR-book/html/htmledition/boolean-retrieval-1.html) — Chapter 1: inverted indexes and retrieval
  사용 문서: [정보 검색과 역색인](./retrieval.md)
- [Stanford IR Book: Evaluation](https://nlp.stanford.edu/IR-book/html/htmledition/evaluation-in-information-retrieval-1.html) — Chapter 8: relevance, precision, recall and test collections
  사용 문서: [검색 정밀도·재현율·평가셋](./retrieval-evaluation.md)
- [Mikolov et al.: Word Representations, 2013](https://arxiv.org/abs/1301.3781) — Word-vector learning and similarity
  사용 문서: [임베딩과 벡터 유사도](./embeddings.md)
- [Vaswani et al.: Attention Is All You Need, 2017](https://arxiv.org/abs/1706.03762) — 3: attention, positions and architecture
  사용 문서: [Transformer와 어텐션](./transformers.md)
- [Gebru et al.: Datasheets for Datasets](https://arxiv.org/abs/1803.09010) — Dataset motivation, collection, uses and limitations
  사용 문서: [데이터셋의 계보와 사용 조건](./datasets.md)
- [Lewis et al.: Retrieval-Augmented Generation, 2020](https://arxiv.org/abs/2005.11401) — 2: combining a retriever and a generator
  사용 문서: [RAG와 검색 근거를 이용한 생성](./rag.md)
- [NIST AI 600-1: Generative AI Profile, 2024](https://nvlpubs.nist.gov/nistpubs/ai/NIST.AI.600-1.pdf) — 2.2 and risk-management actions: confabulation and evaluation
  사용 문서: [생성형 AI의 허구 생성과 근거 검토](./hallucination.md)
- [Greshake et al.: Indirect Prompt Injection, 2023](https://arxiv.org/abs/2302.12173) — Retrieved data as an attack surface
  사용 문서: [프롬프트 주입과 자료의 신뢰 경계](./prompt-injection.md)
- [Yao et al.: ReAct, 2023](https://arxiv.org/abs/2210.03629) — Interleaving reasoning and environment actions
  사용 문서: [AI 에이전트와 도구 실행](./agents.md)
- [NIST: AI Risk Management Framework](https://www.nist.gov/itl/ai-risk-management-framework) — AI RMF 1.0, voluntary use and lifecycle risk management
  사용 문서: [모델 평가와 배포 후 점검](./model-evaluation.md) · [AI 위험 관리와 책임 있는 사용](./ai-risk.md)
