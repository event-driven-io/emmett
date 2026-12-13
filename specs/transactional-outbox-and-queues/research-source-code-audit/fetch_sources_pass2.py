import json
import os
import urllib.request

BASE_DIR = "specs/transactional-outbox-and-queues/research-source-code-audit/sources"
HEADERS = {"User-Agent": "emmett-research-audit"}

EXTRA = {
    "wolverine": ("JasperFx/wolverine", "main", [
        ".claude/docs/serverless_with_outbox_decisions.md",
        "docs/guide/durability/sqlite.md",
        "docs/guide/messaging/transports/sqlite.md",
        "src/Persistence/Wolverine.Postgresql/Schema/OutgoingEnvelopeTable.cs",
        "src/Persistence/Wolverine.Postgresql/Schema/IncomingEnvelopeTable.cs",
        "src/Persistence/Wolverine.Postgresql/Schema/DeadLettersTable.cs",
        "src/Persistence/Wolverine.Postgresql/Transport/PostgresqlQueue.cs",
        "src/Persistence/Wolverine.Postgresql/Transport/PostgresqlQueueListener.cs",
        "src/Persistence/Wolverine.Postgresql/Transport/PostgresqlQueueSender.cs",
        "src/Persistence/Wolverine.Postgresql/Transport/PostgresqlQueueFence.cs",
        "src/Persistence/Wolverine.Postgresql/Transport/QueueOrderingColumn.cs",
    ]),
    "watermill-sql": ("ThreeDotsLabs/watermill-sql", "master", [
        "pkg/sql/queue_schema_adapter_postgresql.go",
        "pkg/sql/queue_offsets_adapter_postgresql.go",
        "pkg/sql/delayed_requeuer.go",
    ]),
    "tansu": ("tansu-io/tansu", "main", [
        "benchmark/openmessaging/README.md",
        "docs/consumer-groups.md",
        "nisshi-storage-sql/src/ddl/020-topic.sql",
        "nisshi-storage-sql/src/ddl/030-topition.sql",
        "nisshi-storage-sql/src/ddl/040-record.sql",
        "nisshi-storage-sql/src/ddl/040-consumer-offset.sql",
        "nisshi-storage-sql/src/ddl/040-watermark.sql",
        "nisshi-storage-sql/src/lite.rs",
        "nisshi-storage-sql/src/lite/policy_compact_compaction.sql",
        "nisshi-storage-sql/src/lite/freelist_count.sql",
    ]),
    "pg-broker": ("justusepostgres/pg_broker", "main", [
        "benchmarks/README.md",
        "benchmarks/omb/README.md",
        "benchmarks/omb/results/2026-11-02/README.md",
        "benchmarks/omb/results/2026-11-03/README.md",
        "benchmarks/omb/results/2026-11-03/background32k-1/pg_broker--0.1.5--0.1.6.sql",
        "benchmarks/omb/results/2026-11-03/background32k-1/pg_broker--0.1.6--0.1.7.sql",
        "benchmarks/omb/profile-write.sql",
        "benchmarks/omb/profile-retention.sql",
        "benchmarks/omb/profile-toast.sql",
    ]),
    "pgq": ("pgq/pgq", "master", [
        "structure/tables.sql",
        "functions/pgq.insert_event.sql",
        "functions/pgq.next_batch.sql",
        "functions/pgq.finish_batch.sql",
        "functions/pgq.maint_rotate_tables.sql",
        "functions/pgq.batch_event_tables.sql",
    ]),
    "liteque": ("karakeep-app/liteque", "main", [
        "src/schema.ts",
        "src/queue.ts",
        "src/drizzle/0000_wonderful_talisman.sql",
        "src/drizzle/0004_dequeue_index.sql",
    ]),
}

for name, (repo, branch, paths) in EXTRA.items():
    out_dir = os.path.join(BASE_DIR, name)
    os.makedirs(out_dir, exist_ok=True)
    ok, fail = 0, []
    for rel_path in paths:
        url = f"https://raw.githubusercontent.com/{repo}/{branch}/{rel_path}"
        local_name = rel_path.replace("/", "__")
        try:
            req = urllib.request.Request(url, headers=HEADERS)
            with urllib.request.urlopen(req, timeout=15) as resp:
                data = resp.read().decode("utf-8", errors="replace")
            with open(os.path.join(out_dir, local_name), "w") as f:
                f.write(data)
            ok += 1
        except Exception as e:
            fail.append((rel_path, str(e)))
    print(f"{name:16s} ok={ok} fail={len(fail)}")
    for p, err in fail:
        print(f"  MISS {p}: {err}")
