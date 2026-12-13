import json
import os
import urllib.request
import urllib.error

BASE_DIR = "specs/transactional-outbox-and-queues/research-source-code-audit/sources"
os.makedirs(BASE_DIR, exist_ok=True)

HEADERS = {"User-Agent": "emmett-research-audit"}

REPOS = {
    "pgmq": ("pgmq/pgmq", [
        "pgmq-extension/sql/pgmq.sql",
        "pgmq-extension/README.md",
        "README.md",
    ]),
    "pg-boss": ("timgit/pg-boss", [
        "src/plans.ts",
        "src/manager.ts",
        "src/boss.ts",
        "docs/readme.md",
        "README.md",
    ]),
    "graphile-worker": ("graphile/worker", [
        "sql/000001.sql",
        "sql/000011.sql",
        "sql/000012.sql",
        "sql/000013.sql",
        "sql/000014.sql",
        "sql/000015.sql",
        "sql/000016.sql",
        "sql/000017.sql",
        "src/sql/getJob.ts",
        "src/sql/completeJobs.ts",
        "src/sql/addJob.ts",
        "website/docs/perf.md",
    ]),
    "river": ("riverqueue/river", [
        "riverdriver/riverpgxv5/internal/dbsqlc/river_job.sql",
        "riverdriver/riverpgxv5/internal/dbsqlc/river_queue.sql",
        "riverdriver/riversqlite/internal/dbsqlc/river_job.sql",
        "riverdriver/riversqlite/internal/dbsqlc/river_queue.sql",
        "riverdriver/riverpgxv5/migration/main/002_initial_schema.up.sql",
        "riverdriver/riverpgxv5/migration/main/005_migration_unique_client.up.sql",
        "riverdriver/riverpgxv5/migration/main/006_bulk_unique.up.sql",
        "riverdriver/riversqlite/migration/main/002_initial_schema.up.sql",
    ]),
    "solid-queue": ("rails/solid_queue", [
        "lib/generators/solid_queue/install/templates/db/queue_schema.rb",
        "app/models/solid_queue/ready_execution.rb",
        "app/models/solid_queue/claimed_execution.rb",
        "app/models/solid_queue/blocked_execution.rb",
        "app/models/solid_queue/semaphore.rb",
        "app/models/solid_queue/job.rb",
        "README.md",
    ]),
    "watermill-sql": ("ThreeDotsLabs/watermill-sql", [
        "pkg/sql/schema_adapter_postgresql.go",
        "pkg/sql/schema_adapter_sqlite.go",
        "pkg/sql/offsets_adapter_postgresql.go",
        "pkg/sql/offsets_adapter_sqlite.go",
        "pkg/sql/subscriber.go",
        "pkg/sql/publisher.go",
    ]),
    "wolverine": ("JasperFx/wolverine", [
        "src/Persistence/Wolverine.Postgresql/PostgresqlMessageStore.cs",
        "src/Persistence/Wolverine.RDBMS/Durability/DurableReceiver.cs",
        "src/Persistence/Wolverine.RDBMS/Polling/DatabaseOperationBatch.cs",
        "src/Persistence/Wolverine.RDBMS/DatabaseSettings.cs",
        "src/Persistence/Wolverine.RDBMS/MessageDatabase.Schema.cs",
        "src/Persistence/Wolverine.RDBMS/MessageDatabase.Incoming.cs",
        "src/Persistence/Wolverine.RDBMS/MessageDatabase.Outgoing.cs",
    ]),
    "tansu": ("tansu-io/tansu", [
        "tansu-storage/src/pg.rs",
        "tansu-storage/src/lite.rs",
        "tansu-storage/src/sql/001-create-tables.sql",
        "README.md",
    ]),
    "pg-broker": ("justusepostgres/pg_broker", [
        "README.md",
    ]),
    "kafgres": ("RayElg/kafgres", [
        "README.md",
    ]),
    "pgq": ("pgq/pgq", [
        "sql/pgq/structure/tables.sql",
        "sql/pgq/functions/insert_event.sql",
        "sql/pgq/functions/next_batch.sql",
        "sql/pgq/functions/finish_batch.sql",
        "sql/pgq/functions/maint_rotate_tables.sql",
    ]),
    "sequin": ("sequinstream/sequin", [
        "README.md",
    ]),
    "liteque": ("karakeep-app/liteque", [
        "README.md",
    ]),
}

def fetch_json(url):
    req = urllib.request.Request(url, headers=HEADERS)
    with urllib.request.urlopen(req, timeout=15) as resp:
        return json.loads(resp.read().decode("utf-8"))

def fetch_text(url):
    req = urllib.request.Request(url, headers=HEADERS)
    with urllib.request.urlopen(req, timeout=15) as resp:
        return resp.read().decode("utf-8", errors="replace")

summary = {}

for name, (repo, paths) in REPOS.items():
    out_dir = os.path.join(BASE_DIR, name)
    os.makedirs(out_dir, exist_ok=True)
    summary[name] = {"repo": repo, "fetched": [], "missing": [], "branch": None}
    try:
        meta = fetch_json(f"https://api.github.com/repos/{repo}")
        branch = meta.get("default_branch", "main")
        summary[name]["branch"] = branch
        summary[name]["stars"] = meta.get("stargazers_count")
        summary[name]["description"] = meta.get("description")
    except Exception as e:
        branch = "main"
        summary[name]["meta_error"] = str(e)

    # Also save repo tree (limited to SQL / schema / queue / broker files) so subagents know exact paths
    try:
        tree = fetch_json(f"https://api.github.com/repos/{repo}/git/trees/{branch}?recursive=1")
        interesting = [
            item["path"] for item in tree.get("tree", [])
            if item.get("type") == "blob" and (
                item["path"].endswith(".sql")
                or "schema" in item["path"].lower()
                or "plan" in item["path"].lower()
                or "migration" in item["path"].lower()
                or "queue" in item["path"].lower()
                or "outbox" in item["path"].lower()
                or "bench" in item["path"].lower()
                or "sqlite" in item["path"].lower()
                or "lite" in item["path"].lower()
                or "offset" in item["path"].lower()
                or "consumer" in item["path"].lower()
            )
        ]
        with open(os.path.join(out_dir, "_repo_tree_filtered.txt"), "w") as f:
            f.write("\n".join(interesting[:400]))
    except Exception as e:
        summary[name]["tree_error"] = str(e)

    for rel_path in paths:
        raw_url = f"https://raw.githubusercontent.com/{repo}/{branch}/{rel_path}"
        local_name = rel_path.replace("/", "__")
        try:
            content = fetch_text(raw_url)
            with open(os.path.join(out_dir, local_name), "w") as f:
                f.write(content)
            summary[name]["fetched"].append(rel_path)
        except Exception as e:
            summary[name]["missing"].append((rel_path, str(e)))

with open(os.path.join(BASE_DIR, "_fetch_summary.json"), "w") as f:
    json.dump(summary, f, indent=2)

for k, v in summary.items():
    print(f"{k:16s} branch={v['branch']} fetched={len(v['fetched'])} missing={len(v['missing'])}")
