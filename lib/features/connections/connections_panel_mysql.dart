part of 'package:querya_desktop/features/connections/connections_panel.dart';

// ─── MySQL connection tile + schema tree (#1505) ─────────────────────────────
//
// Metadata definitions only: the tile shell, databases folder, object groups
// (filter/pin/leaves), lazy loading and chevron behavior come from the shared
// widgets in connections_panel_schema_tree.dart.

class _MysqlConnectionTile extends StatelessWidget {
  const _MysqlConnectionTile({
    required this.connection,
    this.isSelected = false,
    required this.icon,
    required this.iconAsset,
    required this.onRemove,
    required this.onEdit,
    this.moveItems = const [],
    this.onTap,
    this.onMysqlObjectSelected,
    this.onMysqlOpenSqlWorkspace,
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
    String name,
    MysqlObjectKind kind,
  )? onMysqlObjectSelected;
  final void Function(ConnectionRow connection)? onMysqlOpenSqlWorkspace;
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
      openSql: onMysqlOpenSqlWorkspace,
      isExpanded: isExpanded,
      onExpandedChanged: onExpandedChanged,
      loadDatabases: () async {
        MysqlLease? lease;
        try {
          lease = await MysqlService.instance.acquire(
            connection,
            database: connection.databaseName ?? '',
            mode: MysqlSessionMode.readOnly,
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
        onOpenSql: onMysqlOpenSqlWorkspace,
        itemBuilder: (db) => _MysqlDatabaseNode(
          key: material.ValueKey('mysql-db-${conn.id ?? 0}-$db'),
          connection: conn,
          databaseName: db,
          onMysqlObjectSelected: onMysqlObjectSelected,
          onMysqlOpenSqlWorkspace: onMysqlOpenSqlWorkspace,
        ),
      ),
    );
  }
}

class _MysqlDatabaseNode extends StatefulWidget {
  const _MysqlDatabaseNode({
    super.key,
    required this.connection,
    required this.databaseName,
    this.onMysqlObjectSelected,
    this.onMysqlOpenSqlWorkspace,
  });

  final ConnectionRow connection;
  final String databaseName;
  final void Function(
    ConnectionRow connection,
    String database,
    String name,
    MysqlObjectKind kind,
  )? onMysqlObjectSelected;
  final void Function(ConnectionRow connection)? onMysqlOpenSqlWorkspace;

  @override
  State<_MysqlDatabaseNode> createState() => _MysqlDatabaseNodeState();
}

class _MysqlDatabaseNodeState extends State<_MysqlDatabaseNode>
    with TreeLazyLoader<_MysqlDatabaseNode> {
  bool _expanded = false;
  List<String> _tables = [];
  List<String> _views = [];
  List<String> _procedures = [];
  List<String> _functions = [];

  void _toggle() {
    setState(() => _expanded = !_expanded);
    if (_expanded &&
        _tables.isEmpty &&
        _views.isEmpty &&
        _procedures.isEmpty &&
        _functions.isEmpty &&
        !treeLoading) {
      _loadTables();
    }
  }

  Future<void> _loadTables() => runLazyLoad((apply) async {
        MysqlLease? lease;
        try {
          lease = await MysqlService.instance.acquire(
            widget.connection,
            database: widget.databaseName,
            mode: MysqlSessionMode.readOnly,
          );
          final conn = lease.connection;
          final tables = await conn.listTables(schema: widget.databaseName);
          final views = await conn.listViews(schema: widget.databaseName);
          final procs = await conn.listProcedures(schema: widget.databaseName);
          final funcs = await conn.listFunctions(schema: widget.databaseName);
          apply(() {
            _tables = tables;
            _views = views;
            _procedures = procs;
            _functions = funcs;
          });
          final cacheId = widget.connection.id;
          if (cacheId != null) {
            QueryaSchemaObjectCache.instance.merge(
              cacheId,
              QueryaSchemaObjectCache.scopeMysql(widget.databaseName),
              [
                for (final name in tables)
                  QueryaSchemaObject.mysql(
                    database: widget.databaseName,
                    name: name,
                    kind: QueryaSchemaObjectKind.table,
                  ),
                for (final name in views)
                  QueryaSchemaObject.mysql(
                    database: widget.databaseName,
                    name: name,
                    kind: QueryaSchemaObjectKind.view,
                  ),
              ],
            );
          }
        } finally {
          lease?.release();
        }
      });

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    final openSql = widget.onMysqlOpenSqlWorkspace;
    final QueryaOpenSqlWorkspace? openSqlWorkspace = openSql == null
        ? null
        : (conn, {database, schema, name, kind}) => openSql(conn);
    return QueryaTreeIndentGuide(
      depth: 1,
      child: material.Column(
        crossAxisAlignment: material.CrossAxisAlignment.start,
        mainAxisSize: material.MainAxisSize.min,
        children: [
          QueryaConnectionTreeRow(
            label: widget.databaseName,
            leading: TreeExpandChevron(expanded: _expanded),
            icon: QueryaIcons.database,
            iconSize: QueryaIconSizes.treeConnection,
            iconColor: colors.primary.withValues(alpha: 0.7),
            textStyle: material.TextStyle(
              fontSize: 12,
              color: colors.foreground,
            ),
            verticalPadding: 4,
            expanded: _expanded,
            onTap: _toggle,
            connection: widget.connection,
            onContextRefresh: _loadTables,
            onOpenSqlWorkspace: openSqlWorkspace,
          ),
          QueryaAnimatedExpand(
            expanded: _expanded,
            child: material.Column(
              mainAxisSize: material.MainAxisSize.min,
              crossAxisAlignment: material.CrossAxisAlignment.stretch,
              children: [
                if (treeLoading)
                  const ConnectionTreeLoadingRow.nested()
                else if (treeError != null)
                  TreeLoadError(
                    title: 'Could not load tables',
                    message: treeError!,
                    onRetry: _loadTables,
                  ),
                for (final group in [
                  (
                    'Tables',
                    QueryaIcons.tableGroup,
                    QueryaIcons.tableLeaf,
                    MysqlObjectKind.table,
                    _tables
                  ),
                  (
                    'Views',
                    QueryaIcons.viewGroup,
                    QueryaIcons.viewLeaf,
                    MysqlObjectKind.view,
                    _views
                  ),
                  (
                    'Procedures',
                    QueryaIcons.functionGroup,
                    QueryaIcons.functionLeaf,
                    MysqlObjectKind.procedure,
                    _procedures
                  ),
                  (
                    'Functions',
                    QueryaIcons.functionGroup,
                    QueryaIcons.functionLeaf,
                    MysqlObjectKind.function,
                    _functions
                  ),
                ].where((g) => g.$5.isNotEmpty))
                  material.Padding(
                    padding: const material.EdgeInsets.only(bottom: 2),
                    child: _TreeObjectGroupNode(
                      connection: widget.connection,
                      label: group.$1,
                      icon: group.$2,
                      itemIcon: group.$3,
                      items: group.$5,
                      leafKeySegments: [
                        'mysql',
                        group.$4.name,
                        widget.databaseName,
                      ],
                      databaseName: widget.databaseName,
                      onRefresh: _loadTables,
                      onOpenSqlWorkspace: openSqlWorkspace,
                      selects: (sel, item) =>
                          sel.selectedMysqlObject?.database ==
                              widget.databaseName &&
                          sel.selectedMysqlObject?.name == item &&
                          sel.selectedMysqlObject?.kind == group.$4,
                      onItemTap: widget.onMysqlObjectSelected == null
                          ? null
                          : (name) => widget.onMysqlObjectSelected!(
                                widget.connection,
                                widget.databaseName,
                                name,
                                group.$4,
                              ),
                    ),
                  ),
              ],
            ),
          ),
        ],
      ),
    );
  }
}
