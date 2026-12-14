import { constants as sql, type DatabaseSync } from 'node:sqlite';

/** Post-initialization preparation tables. Schema installation has its own exclusive empty-file boundary. */
export const shadowWriteTables: ReadonlySet<string> = new Set(`execution_streams execution_events owner_activities store_owner_issues capture_jobs capture_job_sources capture_work capture_work_sources memory_records memory_revisions memory_heads memory_events comparison_peers memory_scopes provenance_refs activation_batches verification_runs verification_evidence verification_source_units projection_jobs search_projection_jobs search_documents search_fts search_fts_data search_fts_idx search_fts_docsize source_projection_health request_runs request_events request_source_grants request_assemblies request_assembly_memories request_assembly_contexts request_assembly_sources request_attempts source_appends sessions intent_tasks intent_events intent_heads host_info_batches feedback_events source_query_receipts sqlite_sequence project_resources project_rule_publications projects`.split(' '));
const changes = new Set<number>([sql.SQLITE_INSERT,sql.SQLITE_DELETE,sql.SQLITE_UPDATE]);
const forbidden = new Set<number>([sql.SQLITE_ATTACH,sql.SQLITE_DETACH,sql.SQLITE_ALTER_TABLE,sql.SQLITE_CREATE_TABLE,sql.SQLITE_CREATE_TRIGGER,
  sql.SQLITE_CREATE_INDEX,sql.SQLITE_CREATE_VIEW,sql.SQLITE_CREATE_VTABLE,sql.SQLITE_DROP_INDEX,sql.SQLITE_DROP_VIEW,sql.SQLITE_DROP_TRIGGER,sql.SQLITE_DROP_VTABLE,sql.SQLITE_DROP_TABLE]);
export function restrictShadowWrites(db: DatabaseSync) {
  db.setAuthorizer((action,name,_column,database) => {
    if (forbidden.has(action) || action === sql.SQLITE_PRAGMA && (_column !== null || !['user_version','journal_mode','foreign_keys','synchronous','busy_timeout','data_version'].includes(name ?? ''))) return sql.SQLITE_DENY;
    if (changes.has(action) && (database !== 'main' || !name || !shadowWriteTables.has(name))) return sql.SQLITE_DENY;
    return sql.SQLITE_OK;
  });
}
