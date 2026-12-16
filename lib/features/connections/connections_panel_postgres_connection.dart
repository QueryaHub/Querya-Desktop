part of 'package:querya_desktop/features/connections/connections_panel.dart';

// ─── PostgreSQL connection tile (#1505) ──────────────────────────────────────
//
// Thin wrapper: the tile shell (context menu, chevron, lazy databases
// folder) lives in SqlConnectionTile.

class _PostgresConnectionTile extends StatelessWidget {
  const _PostgresConnectionTile({
    required this.connection,
    this.isSelected = false,
    required this.icon,
    required this.iconAsset,
    required this.onRemove,
    required this.onEdit,
    this.moveItems = const [],
    this.onTap,
    this.onPostgresObjectSelected,
    this.onPostgresOpenSqlWorkspace,
    this.isExpanded = false,
    this.onExpandedChanged,
  });

  final ConnectionRow connection;
  final bool isSelected;
  final material.IconData icon;
  final String? iconAsset;
  final VoidCallback onRemove;
  final VoidCallback onEdit;

  /// "Move to folder" menu entries; empty when there is nowhere to move.
  final List<QueryaMenuItem> moveItems;
  final VoidCallback? onTap;
  final void Function(
    ConnectionRow connection,
    String database,
    String schema,
    String name,
    PostgresObjectKind kind,
  )? onPostgresObjectSelected;
  final OnPostgresOpenSqlWorkspace? onPostgresOpenSqlWorkspace;
  final bool isExpanded;
  final ValueChanged<bool>? onExpandedChanged;

  @override
  Widget build(BuildContext context) {
    return SqlConnectionTile(
      connection: connection,
      isSelected: isSelected,
      icon: icon,
      iconAsset: iconAsset,
      onRemove: onRemove,
      onEdit: onEdit,
      moveItems: moveItems,
      onTap: onTap,
      isExpanded: isExpanded,
      onExpandedChanged: onExpandedChanged,
      loadDatabases: () async {
        PgLease? lease;
        try {
          lease = await PostgresService.instance.acquire(
            connection,
            database: connection.databaseName ?? 'postgres',
            mode: PgSessionMode.readOnly,
          );
          return await lease.connection.listDatabases();
        } finally {
          lease?.release();
        }
      },
      buildDatabases: (conn, databases, refresh) => SchemaTreeDatabasesFolder(
        connection: conn,
        databases: databases,
        onRefreshDatabases: refresh,
        onOpenSql: onPostgresOpenSqlWorkspace,
        itemBuilder: (db) => _PgDatabaseNode(
          key: material.ValueKey('pg-db-${conn.id ?? 0}-$db'),
          connection: conn,
          databaseName: db,
          onPostgresObjectSelected: onPostgresObjectSelected,
          onPostgresOpenSqlWorkspace: onPostgresOpenSqlWorkspace,
        ),
      ),
    );
  }
}
